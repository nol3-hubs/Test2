/*
 BADOC SHARED SYNC v7
 Authoritative state is a a shared state row, not file metadata.
 Storage contains the actual files; the DB row contains the current state.
 Realtime fires immediately; 5-second polling is a fallback.
*/
(function(){
  const cfg=window.BADOC_SHARED_CONFIG||{};
  const bucket="exported-files";
  const TABLE="badoc_shared_state";
  const P={upload:"current/uploaded.csv",linehaul:"current/linehaul.csv",linehaulArrivalFlags:"current/linehaul-arrival-flags.json",volumeSnapshot:"current/daily-volume-snapshot.json",onholdExports:"current/onhold-today-exports.json",settings:"current/town-settings.json",riders:"current/riders-data.json",layout:"current/town-layout.json",riderSelections:"current/rider-selections.json",notes:"current/town-group-notes.json"};
  let client=null,channel=null,pollTimer=null,started=false;
  // Serialize cloud pulls. Every caller receives a promise for its own pull,
  // instead of returning early when another device event is already syncing.
  let pullQueue=Promise.resolve();
  const pendingCloudWrites=new Set();
  // Local uploads remain protected from cloud pulls until the authoritative
  // DB state confirms them. This prevents a temporary DB/sync failure from
  // making freshly uploaded data disappear.
  let uploadLocalDirty=false;
  let uploadPendingVersion=0;
  let linehaulLocalDirty=false;
  let linehaulPendingVersion=0;
  try{
    uploadLocalDirty=localStorage.getItem("badoc_upload_dirty_v1")==="1";
    uploadPendingVersion=Number(localStorage.getItem("badoc_upload_pending_version_v1")||0);
    linehaulLocalDirty=localStorage.getItem("badoc_linehaul_dirty_v1")==="1";
    linehaulPendingVersion=Number(localStorage.getItem("badoc_linehaul_pending_version_v1")||0);
  }catch{}
  const deviceId=crypto?.randomUUID?.()||("d-"+Date.now()+"-"+Math.random().toString(36).slice(2));

  // Compact rider attribution ledger derived ONLY from Planning Board's
  // Assigned Today Forward/Return export. It travels inside the existing
  // shared Assigned Today cloud snapshot so no new table or database setup is needed.
  const ASSIGNED_LEDGER_TN_ALIASES=["SPX TN","SLS Tracking Number","SPX Tracking Number","Tracking Number","Tracking No","SPX Tracking No","Waybill Number","AWB"];
  const ASSIGNED_LEDGER_ID_ALIASES=["Driver ID","Rider ID","Delivery Driver ID","Delivery Rider ID","Last Mile Driver ID","LM Driver ID","Courier ID"];
  const ASSIGNED_LEDGER_NAME_ALIASES=["Driver Name","Rider Name","Delivery Driver Name","Delivery Rider Name","Last Mile Driver Name","LM Driver Name","Courier Name","Driver","Rider"];
  const ASSIGNED_LEDGER_TIME_ALIASES=["Assigned Time","Assigned DateTime","Assign Time","Assignment Time","Assigned At","Assigned Date","Pick Up Time","Pickup Time","Pick Up DateTime","Pickup DateTime"];
  function assignedLedgerField(row,aliases){
    const wanted=new Set(aliases.map(value=>String(value).toLowerCase().replace(/[^a-z0-9]/g,"")));
    for(const name of Object.keys(row||{})){
      if(wanted.has(String(name).toLowerCase().replace(/[^a-z0-9]/g,""))&&String(row[name]??"").trim())return String(row[name]).trim();
    }
    return "";
  }
  function assignedLedgerDateKey(raw,fallback){
    const value=String(raw??"").trim();if(!value)return fallback||"";
    let m=value.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    if(m)return m[1]+"-"+String(Number(m[2])).padStart(2,"0")+"-"+String(Number(m[3])).padStart(2,"0");
    m=value.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
    if(m){
      let year=Number(m[3]);if(year<100)year+=2000;
      const first=Number(m[1]),second=Number(m[2]);
      const month=first>12?second:first,day=first>12?first:second;
      if(month>=1&&month<=12&&day>=1&&day<=31)return String(year)+"-"+String(month).padStart(2,"0")+"-"+String(day).padStart(2,"0");
    }
    const parsed=new Date(value);
    if(!Number.isNaN(parsed.getTime())){
      const p={};new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Manila",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(parsed).forEach(part=>{if(part.type!=="literal")p[part.type]=part.value});
      if(p.year&&p.month&&p.day)return p.year+"-"+p.month+"-"+p.day;
    }
    return fallback||"";
  }
  function assignedLedgerManilaToday(){
    const p={};new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Manila",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date()).forEach(part=>{if(part.type!=="literal")p[part.type]=part.value});
    return p.year+"-"+p.month+"-"+p.day;
  }
  function assignedLedgerMillis(raw,dateKey){
    const value=String(raw??"").trim();
    const m=value.match(/(?:^|[ T])(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
    const d=(dateKey||assignedLedgerDateKey(value,"" )).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if(!d)return 0;
    let hour=m?Number(m[1]):0;
    const mer=String(m?.[4]||"").toUpperCase();
    if(mer==="AM"&&hour===12)hour=0;else if(mer==="PM"&&hour<12)hour+=12;
    return Date.UTC(Number(d[1]),Number(d[2])-1,Number(d[3]),hour-8,m?Number(m[2]):0,m?Number(m[3]||0):0);
  }
  function buildAssignedTodayRiderLedger(rows,todayDate){
    const date=String(todayDate||assignedLedgerManilaToday()).trim();
    const result=[];
    (Array.isArray(rows)?rows:[]).forEach(row=>{
      if(!row||typeof row!=="object")return;
      let trackingNumber="";
      try{trackingNumber=String(typeof window.spxTN==="function"?window.spxTN(row)||"":"").trim()}catch{}
      if(!trackingNumber)trackingNumber=assignedLedgerField(row,ASSIGNED_LEDGER_TN_ALIASES);
      const trackingKey=trackingNumber.toUpperCase().replace(/[^A-Z0-9]/g,"");
      if(!trackingKey)return;
      const assignedTime=assignedLedgerField(row,ASSIGNED_LEDGER_TIME_ALIASES);
      const rowDate=assignedLedgerDateKey(assignedTime,date);
      // SPX's Assigned Today request already constrains pick_up_time to today.
      // If the CSV includes the timestamp, verify it; if SPX omits it, retain
      // the server-filtered row under the export's explicit Manila date.
      if(rowDate&&date&&rowDate!==date)return;
      const rawId=assignedLedgerField(row,ASSIGNED_LEDGER_ID_ALIASES);
      const rawName=assignedLedgerField(row,ASSIGNED_LEDGER_NAME_ALIASES);
      const invalid=/^(?:0+|N\/?A|NONE|NULL|UNKNOWN|UNASSIGNED|-)$/i;
      const riderId=invalid.test(rawId)?"":rawId;
      const riderName=invalid.test(rawName)?"":rawName;
      result.push({
        dateKey:rowDate||date,trackingNumber,trackingKey,riderId,riderName,
        town:assignedLedgerField(row,["Town Name","Town","Delivery Town","Municipality"]),
        vehicle:assignedLedgerField(row,["Vehicle Type","Rider Vehicle Type","Driver Vehicle Type"]),
        orderId:assignedLedgerField(row,["Order ID","Shopee Order SN","Order SN","Order Number"]),
        status:assignedLedgerField(row,["Parcel Status To","Status To","Status","Parcel Status","Delivery Status","Current Status"]),
        assignedTime,assignedAtMs:assignedLedgerMillis(assignedTime,rowDate||date),
        source:"Planning Board Assigned Today",capturedAt:Date.now()
      });
    });
    const unique=new Map();result.forEach(row=>unique.set(row.dateKey+"|"+row.trackingKey,row));
    return [...unique.values()];
  }
  function mergeAssignedTodayRiderLedger(previousRows,incomingRows){
    const merged=new Map();
    (Array.isArray(previousRows)?previousRows:[]).forEach(row=>{
      const date=String(row?.dateKey||"").trim(),tn=String(row?.trackingKey||row?.trackingNumber||"").toUpperCase().replace(/[^A-Z0-9]/g,"");
      if(date&&tn)merged.set(date+"|"+tn,{...row,dateKey:date,trackingKey:tn});
    });
    (Array.isArray(incomingRows)?incomingRows:[]).forEach(row=>{
      const date=String(row?.dateKey||"").trim(),tn=String(row?.trackingKey||row?.trackingNumber||"").toUpperCase().replace(/[^A-Z0-9]/g,"");
      if(!date||!tn)return;
      const key=date+"|"+tn,old=merged.get(key);
      if(!old){merged.set(key,{...row,dateKey:date,trackingKey:tn});return;}
      const nextIsNewer=Number(row.assignedAtMs||0)&&Number(old.assignedAtMs||0)
        ?Number(row.assignedAtMs)>=Number(old.assignedAtMs)
        :Number(row.capturedAt||0)>=Number(old.capturedAt||0);
      const preferred=nextIsNewer?row:old,other=nextIsNewer?old:row;
      const preferredId=String(preferred.riderId||"").trim(),otherId=String(other.riderId||"").trim();
      const preferredName=String(preferred.riderName||"").trim(),otherName=String(other.riderName||"").trim();
      const identityConflict=!!((preferredId&&otherId&&preferredId.toUpperCase().replace(/[^A-Z0-9]/g,"")!==otherId.toUpperCase().replace(/[^A-Z0-9]/g,""))||
        (preferredName&&otherName&&preferredName.toUpperCase().replace(/[^A-Z0-9]/g,"")!==otherName.toUpperCase().replace(/[^A-Z0-9]/g,"")));
      merged.set(key,{...other,...preferred,dateKey:date,trackingKey:tn,
        trackingNumber:preferred.trackingNumber||other.trackingNumber,
        riderId:preferredId||(!identityConflict?otherId:""),
        riderName:preferredName||(!identityConflict?otherName:""),
        town:preferred.town||other.town||"",vehicle:preferred.vehicle||other.vehicle||"",
        orderId:preferred.orderId||other.orderId||"",status:preferred.status||other.status||"",
        assignedTime:preferred.assignedTime||other.assignedTime||"",
        source:"Planning Board Assigned Today",capturedAt:Math.max(Number(row.capturedAt||0),Number(old.capturedAt||0))});
    });
    return [...merged.values()].sort((a,b)=>String(a.dateKey).localeCompare(String(b.dateKey))||String(a.trackingKey).localeCompare(String(b.trackingKey)));
  }
  function mergeOnholdHistoryLedger(previousRows,incomingRows){
    const merged=new Map();
    const add=row=>{
      if(!row||typeof row!=="object")return;
      const tn=String(row.tn||row.trackingNumber||row["SPX TN"]||row["SLS Tracking Number"]||"").trim();
      const trackingKey=String(row.trackingKey||tn).toUpperCase().replace(/[^A-Z0-9]/g,"");
      const date=String(row.onholdDate||row.dateKey||"").trim();
      if(!tn||!trackingKey||!date)return;
      const composite=date+"|"+trackingKey,old=merged.get(composite);
      if(!old){merged.set(composite,{...row,key:composite,tn,trackingKey,onholdDate:date});return;}
      const oldId=String(old.riderId||"").trim(),newId=String(row.riderId||"").trim();
      const idConflict=!!(oldId&&newId&&oldId.toUpperCase().replace(/[^A-Z0-9]/g,"")!==newId.toUpperCase().replace(/[^A-Z0-9]/g,""));
      merged.set(composite,{
        ...old,key:composite,tn:old.tn||tn,trackingKey,onholdDate:date,
        onholdAt:old.onholdAt||row.onholdAt||"",riderId:oldId||newId,
        riderName:String(old.riderName||"").trim()||(!idConflict?String(row.riderName||"").trim():""),
        atNumber:old.atNumber||row.atNumber||"",town:old.town||row.town||"",
        vehicle:old.vehicle||row.vehicle||"",area:old.area||row.area||"",
        orderId:old.orderId||row.orderId||"",recordedAt:Number(old.recordedAt||row.recordedAt||0)
      });
    };
    (Array.isArray(previousRows)?previousRows:[]).forEach(add);
    (Array.isArray(incomingRows)?incomingRows:[]).forEach(add);
    return [...merged.values()].sort((a,b)=>String(a.onholdDate).localeCompare(String(b.onholdDate))||String(a.trackingKey).localeCompare(String(b.trackingKey)));
  }

  function status(t){
    const e=document.getElementById("sharedStatus"),s=e?.querySelector(".top-sync-text");
    // Pickup upload success is shown in the Pickup import panel. Do not hide or
    // rewrite the persistent connection indicator when an upload completes.
    if(String(t||"")==="Pickup Orders and Tasks synced to shared cloud")return;
    if(e){e.hidden=false;e.removeAttribute("aria-hidden");e.className="top-sync-status connected";}
    if(s)s.textContent=t;
    // Keep a compact, user-visible record of the last successful cloud sync.
    if(/all devices synced|upload synced|linehaul synced|last upload undone|cleared on all devices/i.test(String(t||""))){
      try{localStorage.setItem("badoc_last_sync_at",String(Date.now()))}catch{}
    }
  }
  function supa(){
    if(client)return client;
    if(!window.BadocCloud||!cfg.url||!cfg.key)throw Error("Cloud configuration missing");
    client=window.BadocCloud.createClient(cfg.url,cfg.key,{
      auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}
    });
    return client;
  }
  function storage(){return supa().storage.from(bucket)}
  // Shared writer lock. Several writers on THIS device (parallel Sync All steps) share
  // one count, so the remote lock is taken by the first and released by the last.
  // The lock lives 45 s and is renewed while held, so a closed or crashed tab frees it
  // quickly instead of blocking everyone for minutes. It is also released on page hide.
  const WRITER_LOCK="badoc-shared-file-writer-v1",WRITER_TTL_MS=45000,WRITER_RENEW_MS=15000,WRITER_WAIT_MS=60000;
  let writerHolds=0,writerRenewTimer=null,writerAcquiring=null;
  function startWriterRenewal(){
    if(writerRenewTimer)return;
    writerRenewTimer=setInterval(async()=>{
      if(writerHolds<=0){clearInterval(writerRenewTimer);writerRenewTimer=null;return;}
      try{const ok=await window.BadocCloud.claim(WRITER_LOCK,deviceId,WRITER_TTL_MS);if(!ok)console.warn("Parcel writer lock renewal was refused; another device may hold it.");}
      catch(error){console.warn("Parcel writer lock renewal:",error)}
    },WRITER_RENEW_MS);
  }
  async function acquireSharedFileWriterLease(){
    const claim=window.BadocCloud?.claim;
    if(typeof claim!=="function")throw Error("Shared parcel writer lock is unavailable; cloud write was stopped to prevent lost uploads.");
    if(writerHolds>0){writerHolds++;return true;}
    // Writers that start together wait for one shared claim attempt.
    if(!writerAcquiring){
      writerAcquiring=(async()=>{
        const deadline=Date.now()+WRITER_WAIT_MS;
        while(true){
          if(await claim(WRITER_LOCK,deviceId,WRITER_TTL_MS))return true;
          if(Date.now()>=deadline)throw Error("Another device is updating shared Parcel Count. Retry after its write finishes.");
          await new Promise(resolve=>setTimeout(resolve,500));
        }
      })().finally(()=>{writerAcquiring=null;});
    }
    await writerAcquiring;
    writerHolds++;
    startWriterRenewal();
    return true;
  }
  async function releaseSharedFileWriterLease(){
    if(writerHolds>0)writerHolds--;
    if(writerHolds>0)return;
    if(writerRenewTimer){clearInterval(writerRenewTimer);writerRenewTimer=null;}
    try{await window.BadocCloud?.release?.(WRITER_LOCK,deviceId)}catch(error){console.warn("Parcel writer lock release:",error)}
  }
  window.addEventListener("pagehide",()=>{
    if(writerHolds>0){writerHolds=0;try{window.BadocCloud?.release?.(WRITER_LOCK,deviceId)}catch(_){}}
  });

  async function put(path,data,type){
    const r=await storage().upload(path,data,{contentType:type||"application/octet-stream",upsert:true,cacheControl:"0"});
    if(r.error)throw Error(r.error.message||"Storage upload failed");
  }
  async function remove(path){
    const r=await storage().remove([path]);
    if(r.error&&!/not found|404|object not found/i.test(r.error.message||""))
      throw Error(r.error.message||"Storage delete failed");
  }
  async function get(path){
    const r=await storage().download(path);
    if(r.error){
      if(/not found|404|object not found/i.test(r.error.message||""))return null;
      throw Error(r.error.message||"Storage download failed");
    }
    return r.data;
  }

  async function state(){
    const c=supa();
    const r=await c.from(TABLE).select("*").eq("id",1).maybeSingle();
    if(r.error)throw Error(r.error.message||"Shared state read failed");
    return r.data||null;
  }
  async function setState(patch){
    const c=supa();
    // Update only the fields that changed. The previous implementation read
    // the whole state row and then upserted a complete snapshot. Two devices
    // doing different sync operations at nearly the same time could therefore
    // overwrite each other's upload_version/upload_exists values with stale data.
    // A partial UPDATE makes each sync operation independent and prevents a
    // Linehaul/Settings/Layout/Notes update from rolling back Parcel Count sync.
    const clean={...(patch||{}),updated_at:new Date().toISOString(),updated_by:deviceId};
    let r=await c.from(TABLE).update(clean).eq("id",1).select().maybeSingle();
    if(r.error)throw Error(r.error.message||"Shared state update failed");
    if(r.data)return r.data;
    // First-run compatibility if the authoritative row does not exist yet.
    const row={
      id:1,
      upload_exists:false,upload_version:0,
      linehaul_exists:false,linehaul_version:0,
      settings_version:0,layout_version:0,notes_version:0,
      ...clean
    };
    r=await c.from(TABLE).insert(row).select().single();
    if(r.error)throw Error(r.error.message||"Shared state create failed");
    return r.data;
  }

  async function announce(kind,action){
    try{
      if(!channel)await ensureRealtime();
      if(channel)await channel.send({
        type:"broadcast",event:"badoc-sync",
        payload:{deviceId,kind,action,at:Date.now()}
      });
    }catch(e){console.warn("Broadcast:",e)}
  }

  async function ensureRealtime(){
    const c=supa();
    if(channel)return;
    channel=c.channel("badoc-shared-state-v7");
    channel.on("broadcast",{event:"badoc-sync"},({payload})=>{
      if(payload?.deviceId===deviceId)return;
      pull(payload?.kind).catch(e=>console.warn("Realtime pull:",e));
    });
    // Also listen to Postgres changes on the authoritative state row.
    channel.on("postgres_changes",
      {event:"UPDATE",schema:"public",table:TABLE,filter:"id=eq.1"},
      payload=>{
        if(payload?.new?.updated_by===deviceId)return;
        pull().catch(e=>console.warn("DB realtime pull:",e));
      }
    );
    channel.subscribe(s=>{
      if(s==="SUBSCRIBED")status("Cloud sync connected");
      else if(s==="CHANNEL_ERROR"||s==="TIMED_OUT")status("Sync reconnecting…");
    });
  }

  async function clearLocalUpload(){
    if(typeof batches!=="undefined")batches=[];
    if(typeof current!=="undefined")current=null;
    uploadLocalDirty=false;uploadPendingVersion=0;
    try{localStorage.removeItem("badoc_upload_dirty_v1");localStorage.removeItem("badoc_upload_pending_version_v1")}catch{}
    if(typeof saveBatches==="function")await saveBatches();
    ["batches","currentBatch","current"].forEach(k=>{try{localStorage.removeItem(k)}catch{}});
    if(typeof render==="function")render();
  }
  async function clearLocalLinehaul(){
    if(typeof linehaulTasks!=="undefined")linehaulTasks=[];
    linehaulLocalDirty=false;linehaulPendingVersion=0;
    try{localStorage.removeItem("badoc_linehaul_dirty_v1");localStorage.removeItem("badoc_linehaul_pending_version_v1")}catch{}
    if(typeof saveLinehaul==="function")saveLinehaul();
    [
      typeof LH_KEY!=="undefined"?LH_KEY:"badoc_linehaul_tasks_town_v1",
      typeof LH_PACKED_KEY!=="undefined"?LH_PACKED_KEY:"badoc_linehaul_packed_rows_v1",
      typeof LH_BLANK_PACKED_KEY!=="undefined"?LH_BLANK_PACKED_KEY:"badoc_linehaul_blank_packed_rows_v1",
      typeof LH_EXPORT_TOTAL_KEY!=="undefined"?LH_EXPORT_TOTAL_KEY:"badoc_linehaul_export_total_v1",
      typeof LH_EXPORT_UNIQUE_KEY!=="undefined"?LH_EXPORT_UNIQUE_KEY:"badoc_linehaul_export_unique_v1"
    ].forEach(k=>{try{localStorage.removeItem(k)}catch{}});
    const f=document.getElementById("linehaulCsvFile");if(f)f.value="";
    if(typeof renderLinehaul==="function")renderLinehaul();
    if(typeof renderLinehaulKpis==="function")renderLinehaulKpis();
    if(typeof window.updateOperationProgress==="function") window.updateOperationProgress();
  }

  async function applyUpload(){
    const b=await get(P.upload);
    if(!b)return;
    if(typeof parseCSV!=="function"||typeof classify!=="function"||typeof saveBatches!=="function")return;
    const raw=await b.text();let rows=[],savedAt=0;
    try{const parsed=JSON.parse(raw);if(parsed?.schemaVersion===1&&Array.isArray(parsed.rows)){rows=parsed.rows;savedAt=Number(parsed.savedAt||0)}else rows=parseCSV(raw)}catch(_){rows=parseCSV(raw)}
    if(window.__badocSyncAllInProgress)return;
    const fallbackTime=savedAt||Date.now();
    rows=rows.map(row=>({...row,_badoc_sourceUploadedAt:Number(row?._badoc_sourceUploadedAt||fallbackTime)}));
    const z=classify(rows);
    const batch={name:"cloud-processed-parcels",time:fallbackTime,rows,valid:z.valid,mis:z.mis,duplicates:0};
    batches=[batch,...(Array.isArray(batches)?batches:[]).filter(x=>x&&x.name!=="cloud-uploaded.csv"&&x.name!=="cloud-processed-parcels")];
    current=batch;await saveBatches();
    if(typeof render==="function")render();
    if(!raw.trim().startsWith("{"))await uploadShared("upload",new Blob([JSON.stringify({schemaVersion:1,recordType:"parcel-records",rows,recordCount:rows.length,savedAt:fallbackTime})],{type:"application/json"}));
  }
  async function applyLinehaul(){
    const b=await get(P.linehaul);
    if(!b)return;
    if(typeof parseLinehaulCSV!=="function")return;
    let sharedArrivalFlags={};
    try{
      const flagsBlob=await get(P.linehaulArrivalFlags);
      if(flagsBlob){
        const parsedFlags=JSON.parse(await flagsBlob.text());
        if(parsedFlags&&typeof parsedFlags==="object"&&!Array.isArray(parsedFlags))sharedArrivalFlags=parsedFlags;
      }
    }catch(err){console.warn("Linehaul arrival flags load:",err)}
    const previousTasks=new Map((Array.isArray(linehaulTasks)?linehaulTasks:[]).map(x=>[x.blank?"__BLANK_LINEHAUL__":String(x.id||"").trim(),x]));
    const imported=parseLinehaulCSV(await b.text());
    if(window.__badocSyncAllInProgress)return;
    if(!imported.length)return;
    const parcelRowsForShared=Array.isArray(current?.rows)?current.rows:[];
    const parcelOrderIndexForShared=typeof buildLinehaulParcelOrderIndex==="function"
      ?buildLinehaulParcelOrderIndex(parcelRowsForShared):null;
    imported.forEach(task=>{
      const id=String(task?.id||"").trim();
      const key=task.blank?"__BLANK_LINEHAUL__":id;
      const previous=previousTasks.get(key);
      if(id&&Object.prototype.hasOwnProperty.call(sharedArrivalFlags,id))task.arrivingInTime=sharedArrivalFlags[id]===true;
      else if(previous&&typeof previous.arrivingInTime==="boolean")task.arrivingInTime=previous.arrivingInTime;
      else task.arrivingInTime=false;
      if(task.blank){task.townBreakdown={};task.matchedCount=0;return}
      const tb=typeof linehaulTownBreakdown==="function"?linehaulTownBreakdown(task,parcelRowsForShared,parcelOrderIndexForShared):{};
      task.townBreakdown=tb;
      task.matchedCount=Object.values(tb).reduce((s,g)=>s+(g.items||[]).length,0);
      Object.entries(tb).forEach(([town,g])=>(g.items||[]).forEach(item=>{
        item.x.town=town;item.x.status=item.x.status||task.status;
      }));
    });
    // Clear first: the shared newer file replaces the older task list on this device.
    linehaulTasks=[...new Map(imported.map(x=>[x.blank?"__BLANK_LINEHAUL__":x.id,x])).values()];
    if(typeof saveLinehaul==="function")saveLinehaul();
    if(typeof renderLinehaul==="function")renderLinehaul();
    if(typeof renderLinehaulKpis==="function")renderLinehaulKpis();
    if(typeof render==="function")render();
    if(typeof window.updateOperationProgress==="function")window.updateOperationProgress();
  }
  const RIDERS_LOCAL_CACHE_KEY="badoc_riders_data_v1";
  function readLocalRidersBackup(){
    try{
      const raw=localStorage.getItem(RIDERS_LOCAL_CACHE_KEY);
      const rows=raw?JSON.parse(raw):null;
      return Array.isArray(rows)?rows:null;
    }catch(error){console.warn("Local Riders Data backup read:",error);return null}
  }
  function saveLocalRidersBackup(rows){
    try{localStorage.setItem(RIDERS_LOCAL_CACHE_KEY,JSON.stringify(Array.isArray(rows)?rows:[]));return true}
    catch(error){console.warn("Local Riders Data backup write:",error);return false}
  }
  async function waitForSharedCloudStart(timeoutMs=20000){
    const deadline=Date.now()+timeoutMs;
    while(!started&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,100));
    if(!started)throw Error("Shared cloud sync is not ready.");
  }
  window.__badocCloudSaveRidersData=async function(rowsInput,meta={}){
    await waitForSharedCloudStart();
    if(!Array.isArray(rowsInput)||!rowsInput.length)throw Error("Riders CSV contains no rider rows.");
    const rows=rowsInput.map(row=>({...row}));
    saveLocalRidersBackup(rows);
    let sharedWriterLease=false;
    pendingCloudWrites.add("settings");
    try{
      await acquireSharedFileWriterLease();sharedWriterLease=true;
      await put(P.riders,new Blob([JSON.stringify(rows)],{type:"application/json"}),"application/json");
      const readback=await get(P.riders);
      if(!readback)throw Error("Riders Data cloud read-back failed: shared file is missing.");
      const verified=JSON.parse(await readback.text());
      if(!Array.isArray(verified)||verified.length!==rows.length)
        throw Error("Riders Data cloud read-back verification failed: row count differs.");
      const originalIds=rows.map(row=>assignedLedgerField(row,["Driver ID","Rider ID","ID","Driver Code"]));
      const verifiedIds=verified.map(row=>assignedLedgerField(row,["Driver ID","Rider ID","ID","Driver Code"]));
      if(originalIds.some((id,index)=>id&&id!==verifiedIds[index]))
        throw Error("Riders Data cloud read-back verification failed: rider IDs differ.");
      const version=Math.max(Date.now(),Number((await state())?.settings_version||0)+1);
      let stateError=null;
      for(let attempt=0;attempt<3;attempt++){
        try{await setState({settings_version:version});stateError=null;break}
        catch(error){stateError=error;await new Promise(resolve=>setTimeout(resolve,350*(attempt+1)))}
      }
      if(stateError)throw stateError;
      seen.settings=version;
      if(typeof ridersData!=="undefined")ridersData=verified;
      if(typeof initRidersData==="function")initRidersData();
      if(typeof renderRiders==="function")renderRiders();
      window.__badocRidersDataCloudLoaded=true;
      window.__badocRidersDataCloudFound=true;
      window.__badocRidersDataCloudCount=verified.length;
      try{window.dispatchEvent(new CustomEvent("badoc:riders-data-updated",{detail:{
        count:verified.length,found:true,source:meta.source||"cloud-save"
      }}))}catch{}
      await announce("settings","riders");
      status("Riders Data saved and verified in shared cloud");
      return {rowCount:verified.length,version,verified:true};
    }finally{
      pendingCloudWrites.delete("settings");
      if(sharedWriterLease)await releaseSharedFileWriterLease();
    }
  };
  async function applyRidersData(){
    const rb=await get(P.riders);
    let cloudFound=false,rows=[];
    if(rb){
      const parsed=JSON.parse(await rb.text());
      if(!Array.isArray(parsed))throw Error("Shared Riders Data file is not a valid row array.");
      rows=parsed;
      cloudFound=true;
      saveLocalRidersBackup(rows);
    }else{
      const localRows=readLocalRidersBackup();
      if(localRows?.length){
        rows=localRows;
        saveLocalRidersBackup(rows);
      }
    }
    if(typeof ridersData!=="undefined")ridersData=rows;
    if(typeof initRidersData==="function")initRidersData();
    if(typeof renderRiders==="function")renderRiders();
    if(!cloudFound&&rows.length){
      try{
        await window.__badocCloudSaveRidersData(rows,{source:"local-cache-migration"});
        cloudFound=true;
      }catch(error){
        window.__badocRidersDataCloudLoaded=false;
        window.__badocRidersDataCloudFound=false;
        window.__badocRidersDataCloudCount=rows.length;
        try{window.dispatchEvent(new CustomEvent("badoc:riders-data-updated",{detail:{
          count:rows.length,found:false,source:"local-cache-pending-cloud"
        }}))}catch{}
        throw error;
      }
    }
    window.__badocRidersDataCloudLoaded=true;
    window.__badocRidersDataCloudFound=cloudFound;
    window.__badocRidersDataCloudCount=rows.length;
    try{window.dispatchEvent(new CustomEvent("badoc:riders-data-updated",{detail:{
      count:rows.length,found:cloudFound,source:cloudFound?"shared-cloud-refresh":"shared-cloud-empty"
    }}))}catch{}
    return rows.length;
  }
  window.__badocReloadSharedRidersData=async function(){
    try{return await applyRidersData()}
    catch(error){
      window.__badocRidersDataCloudLoaded=false;
      console.warn("Shared Riders Data refresh failed:",error);
      throw error;
    }
  };
  async function applySettings(){
    const b=await get(P.settings);
    if(b){
      try{
        const parsed=JSON.parse(await b.text());
        towns=Array.isArray(parsed)?parsed:(parsed?.towns||towns);
        const requiredTownsAdded=ensureRequiredBadocTowns();
        try{localStorage.setItem("pr_towns",JSON.stringify(towns))}catch{}
        // Publish the merged town list once so the new Badoc town is present on every device.
        if(requiredTownsAdded&&typeof saveTownSettings==="function")saveTownSettings();
      }catch(e){console.warn("Settings parse:",e)}
    }
    // Riders Data is stored separately from town settings and is fetched on
    // first load even when the settings version is zero or unchanged.
    try{await applyRidersData()}catch(e){console.warn("Riders data parse:",e)}
    if(typeof render==="function")render();
  }
  async function applyLayout(cloudVersion=0){
    // Preserve a local move only while it is genuinely newer than the cloud copy.
    // A stale dirty flag from a previous failed build must not block syncing forever.
    try{
      if(localStorage.getItem("badoc_town_layout_dirty_v2")==="1"){
        const localMoveAt=Number(localStorage.getItem("badoc_town_layout_dirty_at_v2")||0);
        if(!cloudVersion || localMoveAt>=Number(cloudVersion)){
          console.info("Town layout cloud pull skipped: local layout is newer or awaiting upload.");
          return;
        }
        localStorage.removeItem("badoc_town_layout_dirty_v2");
        localStorage.removeItem("badoc_town_layout_dirty_at_v2");
      }
    }catch{}
    const b=await get(P.layout);
    if(!b)return;
    try{
      const x=JSON.parse(await b.text());
      try{localStorage.setItem(TOWN_LAYOUT_KEY,JSON.stringify(x||{}))}catch{}
      if(typeof render==="function")render();
    }catch(e){console.warn("Town layout parse:",e)}
  }
  async function applyNotes(){
    const b=await get(P.notes);
    if(!b)return;
    try{
      const x=JSON.parse(await b.text());
      try{localStorage.setItem(TOWN_NOTES_KEY,JSON.stringify(x||{}))}catch{}
      if(document.querySelector(".town-rider-picker.open")){window.__badocPendingRiderRender=true;return;}
      if(typeof render==="function")render();
      window.__badocRenderDashboardRiderSummary?.();
    }catch(e){console.warn("Town notes parse:",e)}
  }
  async function applyVolumeSnapshot(){
    const b=await get(P.volumeSnapshot);
    if(!b){
      window.__badocVolumeSnapshot=null;
      try{localStorage.removeItem("badoc_daily_volume_snapshot_v1")}catch{}
      return;
    }
    const x=JSON.parse(await b.text());
    if(!x||x.schemaVersion!==1||!Array.isArray(x.rows)||!x.cycleKey)throw Error("Shared daily volume snapshot has an invalid format.");
    window.__badocVolumeSnapshot=x;
    try{localStorage.setItem("badoc_daily_volume_snapshot_v1",JSON.stringify(x))}catch(e){console.warn("Local volume snapshot cache:",e)}
  }
  async function applyOnholdExports(sharedState){
    const version=Number(sharedState?.onhold_version||0);
    if(sharedState?.onhold_exists!==true){
      // A missing legacy field is not a remote delete. Only clear when a newer
      // explicit cloud state says the shared Assigned Today snapshot was removed.
      if(sharedState?.onhold_exists===false&&version>0){
        await badocClearOnholdExportRows();
        window.__badocActualScannedAssignedLedgerRows=[];
        try{window.dispatchEvent(new CustomEvent("badoc:assigned-today-ledger-updated",{detail:{count:0,source:"cloud-clear"}}))}catch{}
        try{if(typeof render==="function")render()}catch(e){}
        try{if(typeof renderRecords==="function")renderRecords()}catch(e){}
      }
      return 0;
    }
    await window.__badocOnholdExportsReady;
    const b=await get(P.onholdExports);
    if(!b)throw Error("Shared Assigned Today state exists, but its cloud export file is missing.");
    const record=JSON.parse(await b.text());
    if(!record||record.schemaVersion!==1||record.recordType!=="onhold-today-exports"||!Array.isArray(record.rows))
      throw Error("Shared Assigned Today export has an invalid format.");
    if(window.__badocSyncAllInProgress)return 0;
    const rows=badocSaveOnholdExportRows(record.rows);
    window.__badocActualScannedAssignedLedgerRows=Array.isArray(record.assignedRiderLedger)?record.assignedRiderLedger:buildAssignedTodayRiderLedger(rows,record.todayDate||assignedLedgerManilaToday());
    const cloudHistory=mergeOnholdHistoryLedger([],record.onholdHistory);
    window.__badocActualScannedOnholdHistoryCloudRows=cloudHistory;
    window.__badocActualScannedOnholdHistoryRows=mergeOnholdHistoryLedger(
      window.__badocActualScannedOnholdHistoryRows,cloudHistory
    );
    try{window.dispatchEvent(new CustomEvent("badoc:actual-scanned-onhold-history-updated",{detail:{
      rows:cloudHistory,source:"cloud",count:cloudHistory.length
    }}))}catch{}
    try{await badocPersistOnholdExportRows(rows)}catch(error){console.warn("Assigned Today local cache save failed; cloud copy remains available:",error)}
    try{window.dispatchEvent(new CustomEvent("badoc:assigned-today-ledger-updated",{detail:{count:window.__badocActualScannedAssignedLedgerRows.length,source:"cloud"}}))}catch{}
    if(!Array.isArray(record.assignedRiderLedger)&&rows.length&&typeof window.__badocCloudSaveAssignedTodayRiderLedger==="function"){
      window.__badocCloudSaveAssignedTodayRiderLedger(window.__badocActualScannedAssignedLedgerRows)
        .catch(error=>console.warn("Assigned Today ledger migration:",error));
    }
    const live=badocGetOnholdRows(typeof getParcelCountRows==="function"?getParcelCountRows():[],false);
    window.__badocOnholdTnKeys=new Set(live.map(row=>badocOnholdKey(spxTN(row))).filter(Boolean));
    try{if(typeof render==="function")render()}catch(e){console.warn("Assigned Today cloud render:",e)}
    try{window.updateOperationProgress?.()}catch(e){}
    try{if(typeof renderRecords==="function")renderRecords()}catch(e){}
    return rows.length;
  }
  async function applyRiderSelections(){
    const b=await get(P.riderSelections);
    if(!b)return false;
    try{
      const x=JSON.parse(await b.text());
      const version=Number(x?.version||0);
      const notes=x?.notes&&typeof x.notes==="object"?x.notes:{};
      const localVersion=Number(localStorage.getItem("badoc_rider_selection_version_v1")||0);
      if(version && version<localVersion)return false;
      try{localStorage.setItem(TOWN_NOTES_KEY,JSON.stringify(notes));localStorage.setItem("badoc_rider_selection_version_v1",String(version||Date.now()))}catch{}
      if(document.querySelector(".town-rider-picker.open")){window.__badocPendingRiderRender=true;return true;}
      if(typeof render==="function")render();
      window.__badocRenderDashboardRiderSummary?.();
      return true;
    }catch(e){console.warn("Rider selections parse:",e);return false}
  }

  let seen={upload:0,linehaul:0,volumeSnapshot:-1,onholdExports:-1,settings:-1,layout:0,notes:0};
  async function pullOnce(kind){
    try{
      const s=await state();
      if(!s){window.__badocVolumeSnapshotCloudReady=true;status("Shared state not set");throw Error("Shared cloud state is not initialized.");}
      if(kind==="upload"){
        if(!window.__badocSyncAllInProgress&&!pendingCloudWrites.has("upload")&&!uploadLocalDirty){
          if(!s.upload_exists)await clearLocalUpload();else await applyUpload();
          seen.upload=Number(s.upload_version||0);
        }
      }else if(kind==="linehaul"){
        // Do not let a background pull erase a freshly uploaded Linehaul file
        // while its cloud state is still being published.
        if(!window.__badocSyncAllInProgress&&!pendingCloudWrites.has("linehaul")&&!linehaulLocalDirty){
          if(!s.linehaul_exists)await clearLocalLinehaul();else await applyLinehaul();
          seen.linehaul=Number(s.linehaul_version||0);
        }
      }else if(kind==="volumeSnapshot"){
        await applyVolumeSnapshot();
        seen.upload=Number(s.upload_version||0);
        seen.volumeSnapshot=Number(s.upload_version||0);
      }else if(kind==="onholdExports"){
        if(!window.__badocSyncAllInProgress){
          await applyOnholdExports(s);
          seen.onholdExports=Number(s.onhold_version||0);
        }
      }else if(kind==="settings"){
        if(!pendingCloudWrites.has("settings")){
          if(Number(s.settings_version||0)>seen.settings||window.__badocRidersDataCloudLoaded!==true)await applySettings();
          seen.settings=Number(s.settings_version||0);
        }
      }else if(kind==="layout"){
        if(Number(s.layout_version||0)>seen.layout)await applyLayout(Number(s.layout_version||0));
        seen.layout=Number(s.layout_version||0);
      }else if(kind==="notes"){
        if(Number(s.notes_version||0)>seen.notes)await applyNotes();
        seen.notes=Number(s.notes_version||0);
      }else if(kind==="riderSelections"){
        if(Number(s.notes_version||0)>seen.notes)await applyRiderSelections();
        seen.notes=Math.max(seen.notes,Number(s.notes_version||0));
      }else{
        // Warm the download cache for every file this pull is about to apply, in
        // parallel. The apply steps below are unchanged and still run in the same
        // order; their get() calls are then served by the validated IndexedDB cache
        // instead of waiting on one network round trip after another.
        try{
          const idle=!window.__badocSyncAllInProgress;
          const warm=[];
          if(idle&&!pendingCloudWrites.has("upload")&&!uploadLocalDirty&&s.upload_exists&&Number(s.upload_version||0)>seen.upload)warm.push(P.upload);
          if(idle&&!pendingCloudWrites.has("linehaul")&&!linehaulLocalDirty&&s.linehaul_exists&&Number(s.linehaul_version||0)>seen.linehaul)warm.push(P.linehaul,P.linehaulArrivalFlags);
          if(Number(s.upload_version||0)>seen.volumeSnapshot)warm.push(P.volumeSnapshot);
          if(idle&&Number(s.onhold_version||0)>0&&Number(s.onhold_version||0)>seen.onholdExports)warm.push(P.onholdExports);
          if(!pendingCloudWrites.has("settings")&&(Number(s.settings_version||0)>seen.settings||window.__badocRidersDataCloudLoaded!==true))warm.push(P.settings);
          if(Number(s.layout_version||0)>seen.layout)warm.push(P.layout);
          if(Number(s.notes_version||0)>seen.notes)warm.push(P.notes,P.riderSelections);
          if(warm.length>1)await Promise.all(warm.map(path=>get(path).catch(()=>null)));
        }catch(_){}
        if(!window.__badocSyncAllInProgress&&!pendingCloudWrites.has("upload")&&!uploadLocalDirty){
          if(!s.upload_exists)await clearLocalUpload();else if(Number(s.upload_version||0)>seen.upload)await applyUpload();
        }
        if(!window.__badocSyncAllInProgress&&!pendingCloudWrites.has("linehaul")&&!linehaulLocalDirty){
          if(!s.linehaul_exists)await clearLocalLinehaul();else if(Number(s.linehaul_version||0)>seen.linehaul)await applyLinehaul();
        }
        if(Number(s.upload_version||0)>seen.volumeSnapshot){
          await applyVolumeSnapshot();
          seen.volumeSnapshot=Number(s.upload_version||0);
        }
        if(!window.__badocSyncAllInProgress){
          const cloudOnholdVersion=Number(s.onhold_version||0);
          if(cloudOnholdVersion>0&&cloudOnholdVersion>seen.onholdExports){
            await applyOnholdExports(s);
            seen.onholdExports=cloudOnholdVersion;
          }else if(!s.onhold_exists&&cloudOnholdVersion===0&&seen.onholdExports<0){
            // One-time migration: this browser may have an Assigned Today snapshot
            // saved locally by the previous IndexedDB-only build. Publish it only
            // when the shared cloud has never held an Assigned Today version.
            await window.__badocOnholdExportsReady;
            const localRows=Array.isArray(window.__badocOnholdExportRows)?window.__badocOnholdExportRows:[];
            if(localRows.length&&typeof window.__badocCloudSaveOnholdToday==="function"){
              const migrated=await window.__badocCloudSaveOnholdToday(localRows,{migratedFromLocalCache:true});
              seen.onholdExports=Number(migrated?.version||cloudOnholdVersion);
            }else{
              seen.onholdExports=cloudOnholdVersion;
            }
          }
        }
        if(!pendingCloudWrites.has("settings")&&(Number(s.settings_version||0)>seen.settings||window.__badocRidersDataCloudLoaded!==true))await applySettings();
        if(!pendingCloudWrites.has("settings"))seen.settings=Number(s.settings_version||0);
        if(Number(s.layout_version||0)>seen.layout)await applyLayout(Number(s.layout_version||0));
        if(Number(s.notes_version||0)>seen.notes){
          await applyNotes();
          await applyRiderSelections();
        }
        seen={
          ...seen,
          ...(window.__badocSyncAllInProgress?{}:{
            upload:Number(s.upload_version||0),
            linehaul:Number(s.linehaul_version||0),
            onholdExports:Number(s.onhold_version||0)
          }),
          volumeSnapshot:Number(s.upload_version||0),
          settings:Number(s.settings_version||0),
          layout:Number(s.layout_version||0),
          notes:Number(s.notes_version||0)
        };
      }
      window.__badocVolumeSnapshotCloudReady=true;
      status("All devices synced");
      if(typeof window.updateOperationProgress==="function")window.updateOperationProgress();
    }catch(e){
      console.warn("Shared pull:",e);
      status("Sync retrying…");
      throw e;
    }
  }

  function pull(kind){
    const run=pullQueue.catch(()=>{}).then(()=>pullOnce(kind));
    pullQueue=run;
    return run;
  }

  window.__badocCloudLoadActualScannedOnholdHistory=async function(){
    const deadline=Date.now()+20000;
    while(!started&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,100));
    if(!started)throw Error("Shared cloud sync is not ready.");
    const blob=await get(P.onholdExports);
    if(!blob){
      window.__badocActualScannedOnholdHistoryCloudRows=[];
      return {available:false,rows:[],count:0,checkedAt:Date.now()};
    }
    const record=JSON.parse(await blob.text());
    if(!record||record.schemaVersion!==1||record.recordType!=="onhold-today-exports")
      throw Error("Shared Assigned Today cloud record has an invalid format.");
    const rows=mergeOnholdHistoryLedger([],record.onholdHistory);
    window.__badocActualScannedOnholdHistoryCloudRows=rows;
    const merged=mergeOnholdHistoryLedger(window.__badocActualScannedOnholdHistoryRows,rows);
    window.__badocActualScannedOnholdHistoryRows=merged;
    return {available:true,rows,count:rows.length,mergedCount:merged.length,savedAt:Number(record.onholdHistorySavedAt||0),checkedAt:Date.now()};
  };

  // Publish the Planning Board Assigned Today export and its compact rider/TN
  // ledger in one shared cloud file. The ledger is append/merge-by-date+TN,
  // so status refreshes and next-day exports do not erase earlier attribution.
  window.__badocCloudSaveOnholdToday=async function(rowsInput,meta={}){
    const deadline=Date.now()+20000;
    while(!started&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,100));
    if(!started)throw Error("Shared cloud sync is not ready.");
    if(!Array.isArray(rowsInput))throw Error("Assigned Today export rows are invalid.");
    const rows=badocSaveOnholdExportRows(rowsInput);
    try{await badocPersistOnholdExportRows(rows)}catch(error){console.warn("Assigned Today local backup failed; continuing with cloud save:",error)}
    let sharedWriterLease=false;
    try{
      await acquireSharedFileWriterLease();sharedWriterLease=true;
      const previousBlob=await get(P.onholdExports);
      let previousRecord=null;
      if(previousBlob){try{previousRecord=JSON.parse(await previousBlob.text())}catch{previousRecord=null}}
      const previousLedger=Array.isArray(previousRecord?.assignedRiderLedger)
        ?previousRecord.assignedRiderLedger
        :(Array.isArray(previousRecord?.rows)?buildAssignedTodayRiderLedger(previousRecord.rows,previousRecord.todayDate||assignedLedgerManilaToday()):[]);
      const incomingLedger=buildAssignedTodayRiderLedger(rows,String(meta?.todayDate||assignedLedgerManilaToday()));
      const assignedRiderLedger=mergeAssignedTodayRiderLedger(previousLedger,incomingLedger);
      const onholdHistory=mergeOnholdHistoryLedger(previousRecord?.onholdHistory,window.__badocActualScannedOnholdHistoryRows);
      const currentState=await state();
      const version=Math.max(Date.now(),Number(currentState?.onhold_version||0)+1);
      const payload={
        schemaVersion:1,
        recordType:"onhold-today-exports",
        rows,
        rowCount:rows.length,
        todayDate:String(meta?.todayDate||assignedLedgerManilaToday()),
        forwardRowCount:Number(meta?.forwardRowCount||0),
        returnRowCount:Number(meta?.returnRowCount||0),
        assignedRiderLedger,
        assignedRiderLedgerVersion:1,
        onholdHistory,
        onholdHistoryCount:onholdHistory.length,
        onholdHistoryVersion:1,
        ledgerSavedAt:Date.now(),
        savedAt:Date.now(),
        savedBy:deviceId
      };
      pendingCloudWrites.add("onholdExports");
      await put(P.onholdExports,new Blob([JSON.stringify(payload)],{type:"application/json"}),"application/json");
      let stateError=null;
      for(let attempt=0;attempt<3;attempt++){
        try{await setState({onhold_exists:true,onhold_version:version});stateError=null;break;}
        catch(error){stateError=error;await new Promise(resolve=>setTimeout(resolve,350*(attempt+1)))}
      }
      if(stateError)throw stateError;
      seen.onholdExports=version;
      window.__badocOnholdExportRows=rows;
      window.__badocActualScannedAssignedLedgerRows=assignedRiderLedger;
      window.__badocActualScannedOnholdHistoryCloudRows=onholdHistory;
      window.__badocActualScannedOnholdHistoryRows=mergeOnholdHistoryLedger(
        window.__badocActualScannedOnholdHistoryRows,onholdHistory
      );
      try{window.dispatchEvent(new CustomEvent("badoc:actual-scanned-onhold-history-updated",{detail:{
        rows:onholdHistory,source:"cloud-save",count:onholdHistory.length
      }}))}catch{}
      const live=badocGetOnholdRows(typeof getParcelCountRows==="function"?getParcelCountRows():[],false);
      window.__badocOnholdTnKeys=new Set(live.map(row=>badocOnholdKey(spxTN(row))).filter(Boolean));
      try{window.dispatchEvent(new CustomEvent("badoc:assigned-today-ledger-updated",{detail:{count:assignedRiderLedger.length,source:"cloud-save"}}))}catch{}
      await announce("onholdExports","save");
      status("Assigned Today and rider mapping synced to shared cloud");
      return {rowCount:rows.length,ledgerCount:assignedRiderLedger.length,version,savedAt:payload.savedAt};
    }catch(error){
      status("Assigned Today cloud sync failed — local copy kept");
      throw Error("Assigned Today is saved on this device, but the shared cloud write failed: "+String(error?.message||error));
    }finally{
      pendingCloudWrites.delete("onholdExports");
      if(sharedWriterLease)await releaseSharedFileWriterLease();
    }
  };
  // Used for one-time migration of an older cloud snapshot that predates the
  // rider ledger. It only updates the ledger field, preserving the export rows.
  // Publish device-captured OnHold events into the shared Assigned Today snapshot.
  window.__badocCloudSaveActualScannedOnholdHistory=async function(rowsInput){
    const deadline=Date.now()+20000;
    while(!started&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,100));
    if(!started)throw Error("Shared cloud sync is not ready.");
    if(!Array.isArray(rowsInput))throw Error("Actual Scanned OnHold history is invalid.");
    const incoming=mergeOnholdHistoryLedger([],rowsInput);
    if(!incoming.length)return {historyCount:0,saved:false};
    let sharedWriterLease=false;
    pendingCloudWrites.add("onholdExports");
    try{
      await acquireSharedFileWriterLease();sharedWriterLease=true;
      const previousBlob=await get(P.onholdExports);
      let previousRecord=null;
      if(previousBlob){try{previousRecord=JSON.parse(await previousBlob.text())}catch{previousRecord=null}}
      const validPrevious=previousRecord&&previousRecord.schemaVersion===1&&previousRecord.recordType==="onhold-today-exports"&&Array.isArray(previousRecord.rows);
      const rows=validPrevious?previousRecord.rows:(Array.isArray(window.__badocOnholdExportRows)?window.__badocOnholdExportRows:[]);
      const oldLedger=Array.isArray(previousRecord?.assignedRiderLedger)?previousRecord.assignedRiderLedger:
        (Array.isArray(rows)?buildAssignedTodayRiderLedger(rows,previousRecord?.todayDate||assignedLedgerManilaToday()):[]);
      const mergedHistory=mergeOnholdHistoryLedger(previousRecord?.onholdHistory,
        mergeOnholdHistoryLedger(window.__badocActualScannedOnholdHistoryRows,incoming));
      const payload={
        ...(validPrevious?previousRecord:{}),schemaVersion:1,recordType:"onhold-today-exports",
        rows:Array.isArray(rows)?rows:[],rowCount:Array.isArray(rows)?rows.length:0,
        todayDate:String(previousRecord?.todayDate||assignedLedgerManilaToday()),
        assignedRiderLedger:oldLedger,assignedRiderLedgerVersion:1,
        onholdHistory:mergedHistory,onholdHistoryCount:mergedHistory.length,onholdHistoryVersion:1,
        ledgerSavedAt:Number(previousRecord?.ledgerSavedAt||Date.now()),
        savedAt:Date.now(),savedBy:deviceId,onholdHistorySavedAt:Date.now()
      };
      const currentState=await state(),version=Math.max(Date.now(),Number(currentState?.onhold_version||0)+1);
      await put(P.onholdExports,new Blob([JSON.stringify(payload)],{type:"application/json"}),"application/json");
      const readback=await get(P.onholdExports);
      if(!readback)throw Error("OnHold history cloud read-back failed: shared file is missing.");
      const verified=JSON.parse(await readback.text());
      const verifiedHistory=Array.isArray(verified?.onholdHistory)?verified.onholdHistory:[];
      const verifiedKeys=new Set(verifiedHistory.map(row=>String(row?.key||"")));
      if(incoming.some(row=>!verifiedKeys.has(row.key)))throw Error("OnHold history cloud read-back verification failed.");
      let stateError=null;
      for(let attempt=0;attempt<3;attempt++){
        try{await setState({onhold_exists:true,onhold_version:version});stateError=null;break;}
        catch(error){stateError=error;await new Promise(resolve=>setTimeout(resolve,350*(attempt+1)))}
      }
      if(stateError)throw stateError;
      seen.onholdExports=version;
      window.__badocActualScannedOnholdHistoryCloudRows=mergeOnholdHistoryLedger([],verifiedHistory);
      window.__badocActualScannedOnholdHistoryRows=mergeOnholdHistoryLedger(
        window.__badocActualScannedOnholdHistoryRows,window.__badocActualScannedOnholdHistoryCloudRows
      );
      try{window.dispatchEvent(new CustomEvent("badoc:actual-scanned-onhold-history-updated",{detail:{
        rows:window.__badocActualScannedOnholdHistoryCloudRows,source:"cloud-save",count:window.__badocActualScannedOnholdHistoryCloudRows.length
      }}))}catch{}
      await announce("onholdExports","history-save");
      status("Actual Scanned OnHold history synced to shared cloud");
      return {historyCount:verifiedHistory.length,version,savedAt:payload.onholdHistorySavedAt};
    }catch(error){
      status("OnHold history cloud sync failed — local history kept");
      throw Error("OnHold history is saved on this device, but its shared cloud write failed: "+String(error?.message||error));
    }finally{
      pendingCloudWrites.delete("onholdExports");
      if(sharedWriterLease)await releaseSharedFileWriterLease();
    }
  };

  window.__badocCloudSaveAssignedTodayRiderLedger=async function(ledgerRows){
    const deadline=Date.now()+20000;
    while(!started&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,100));
    if(!started)throw Error("Shared cloud sync is not ready.");
    if(!Array.isArray(ledgerRows))throw Error("Assigned Today rider ledger is invalid.");
    let sharedWriterLease=false;
    try{
      await acquireSharedFileWriterLease();sharedWriterLease=true;
      const blob=await get(P.onholdExports);
      if(!blob)throw Error("There is no shared Assigned Today export to attach the rider ledger to.");
      const record=JSON.parse(await blob.text());
      if(!record||record.schemaVersion!==1||record.recordType!=="onhold-today-exports"||!Array.isArray(record.rows))throw Error("Shared Assigned Today export has an invalid format.");
      const assignedRiderLedger=mergeAssignedTodayRiderLedger(record.assignedRiderLedger,ledgerRows);
      const payload={...record,assignedRiderLedger,assignedRiderLedgerVersion:1,ledgerSavedAt:Date.now()};
      const currentState=await state();
      const version=Math.max(Date.now(),Number(currentState?.onhold_version||0)+1);
      await put(P.onholdExports,new Blob([JSON.stringify(payload)],{type:"application/json"}),"application/json");
      let stateError=null;
      for(let attempt=0;attempt<3;attempt++){
        try{await setState({onhold_exists:true,onhold_version:version});stateError=null;break;}
        catch(error){stateError=error;await new Promise(resolve=>setTimeout(resolve,350*(attempt+1)))}
      }
      if(stateError)throw stateError;
      seen.onholdExports=version;
      window.__badocActualScannedAssignedLedgerRows=assignedRiderLedger;
      await announce("onholdExports","ledger");
      try{window.dispatchEvent(new CustomEvent("badoc:assigned-today-ledger-updated",{detail:{count:assignedRiderLedger.length,source:"cloud-migration"}}))}catch{}
      return {ledgerCount:assignedRiderLedger.length,version};
    }finally{if(sharedWriterLease)await releaseSharedFileWriterLease();}
  };
  window.__badocCloudClearOnholdToday=async function(){
    const deadline=Date.now()+15000;
    while(!started&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,100));
    if(!started)throw Error("Shared cloud sync is not ready.");
    let sharedWriterLease=false;
    pendingCloudWrites.add("onholdExports");
    try{
      await acquireSharedFileWriterLease();sharedWriterLease=true;
      const blob=await get(P.onholdExports);
      let record=null;
      if(blob){try{record=JSON.parse(await blob.text())}catch{record=null}}
      const preservedLedger=Array.isArray(record?.assignedRiderLedger)
        ?record.assignedRiderLedger
        :(Array.isArray(window.__badocActualScannedAssignedLedgerRows)?window.__badocActualScannedAssignedLedgerRows:[]);
      const currentState=await state();
      const version=Math.max(Date.now(),Number(currentState?.onhold_version||0)+1);
      // Clear the OnHold Today snapshot without deleting the separate
      // Assigned Today rider history stored in the same shared cloud record.
      const payload={
        schemaVersion:1,recordType:"onhold-today-exports",rows:[],rowCount:0,
        todayDate:String(record?.todayDate||assignedLedgerManilaToday()),
        assignedRiderLedger:preservedLedger,assignedRiderLedgerVersion:1,
        onholdHistory:mergeOnholdHistoryLedger(record?.onholdHistory,window.__badocActualScannedOnholdHistoryRows),
        onholdHistoryCount:mergeOnholdHistoryLedger(record?.onholdHistory,window.__badocActualScannedOnholdHistoryRows).length,
        onholdHistoryVersion:1,
        ledgerSavedAt:Number(record?.ledgerSavedAt||Date.now()),
        savedAt:Date.now(),savedBy:deviceId,onholdRowsClearedAt:Date.now()
      };
      await put(P.onholdExports,new Blob([JSON.stringify(payload)],{type:"application/json"}),"application/json");
      let stateError=null;
      for(let attempt=0;attempt<3;attempt++){
        try{await setState({onhold_exists:true,onhold_version:version});stateError=null;break}
        catch(error){stateError=error;await new Promise(resolve=>setTimeout(resolve,350*(attempt+1)))}
      }
      if(stateError)throw stateError;
      seen.onholdExports=version;
      await announce("onholdExports","clear-rows");
      await badocClearOnholdExportRows();
      window.__badocActualScannedAssignedLedgerRows=preservedLedger;
      window.__badocActualScannedOnholdHistoryCloudRows=mergeOnholdHistoryLedger([],payload.onholdHistory);
      window.__badocActualScannedOnholdHistoryRows=mergeOnholdHistoryLedger(
        window.__badocActualScannedOnholdHistoryRows,window.__badocActualScannedOnholdHistoryCloudRows
      );
      try{window.dispatchEvent(new CustomEvent("badoc:actual-scanned-onhold-history-updated",{detail:{
        rows:window.__badocActualScannedOnholdHistoryCloudRows,source:"cloud-clear-preserve",count:window.__badocActualScannedOnholdHistoryCloudRows.length
      }}))}catch{}
      try{window.dispatchEvent(new CustomEvent("badoc:assigned-today-ledger-updated",{detail:{count:preservedLedger.length,source:"cloud-preserved-after-onhold-clear"}}))}catch{}
      return true;
    }finally{
      pendingCloudWrites.delete("onholdExports");
      if(sharedWriterLease)await releaseSharedFileWriterLease();
    }
  };

  // Expose a safe bridge for non-file imports (e.g. SPX automatic sync) so
  // freshly imported Linehaul data is published to the shared cloud state
  // before the background pull can replace it with an older snapshot.
  window.__badocCloudUploadLinehaulText = async function(text,fileName="inbound_to_from_spx.csv"){
    const deadline=Date.now()+15000;
    while(!started && Date.now()<deadline){
      await new Promise(r=>setTimeout(r,100));
    }
    if(!started) throw Error("Shared cloud sync is not ready.");
    const blob=new Blob([String(text||"")],{type:"text/csv"});
    return uploadShared("linehaul",blob);
  };

  // Parcel CSV uploads share one cloud object. Serialize writes to prevent two
  // simultaneous SPX exports from reading the same old snapshot and overwriting
  // one another. During Sync All, buffer both exports and publish them in a
  // deterministic order: inbound first, delivery-status export second (newest
  // status wins when a tracking number appears in both files).
  let parcelCloudWriteQueue=Promise.resolve();
  let syncAllParcelCloudBuffer=null;
  function queueParcelCloudWrite(text,fileName){
    const rows=typeof parseCSV==="function"?parseCSV(String(text||"")):[];
    if(!rows.length)throw Error("No processed parcel records were available for cloud sync.");
    const uploadedAt=Date.now(),batchId=`cloud-${uploadedAt.toString(36)}`;
    const stampedRows=rows.map(row=>({...row,_badoc_sourceUploadedAt:Number(row?._badoc_sourceUploadedAt||uploadedAt),_badoc_sourceBatchId:String(row?._badoc_sourceBatchId||batchId)}));
    const blob=new Blob([JSON.stringify({schemaVersion:1,recordType:"parcel-records",rows:stampedRows,recordCount:stampedRows.length,savedAt:uploadedAt})],{type:"application/json"});
    const task=()=>uploadShared("upload",blob);
    const next=parcelCloudWriteQueue.catch(()=>{}).then(task);
    parcelCloudWriteQueue=next.catch(()=>{});
    return next;
  }
  window.__badocBeginSyncAllParcelCloudBuffer=function(){
    syncAllParcelCloudBuffer=[];
    return true;
  };
  window.__badocFlushSyncAllParcelCloudBuffer=async function(){
    const pending=Array.isArray(syncAllParcelCloudBuffer)?syncAllParcelCloudBuffer:[];
    syncAllParcelCloudBuffer=null;
    const rank=source=>source==="spx-inbound"?0:source==="spx-delivery"?1:2;
    pending.sort((a,b)=>rank(a.source)-rank(b.source));
    for(const item of pending) await queueParcelCloudWrite(item.text,item.fileName);
    return {uploaded:pending.length,sources:pending.map(x=>x.source)};
  };
  window.__badocCloudUploadParcelText = async function(text,fileName="export_forward_order.csv",source=""){
    const deadline=Date.now()+15000;
    while(!started && Date.now()<deadline){
      await new Promise(r=>setTimeout(r,100));
    }
    if(!started) throw Error("Shared cloud sync is not ready.");
    if(Array.isArray(syncAllParcelCloudBuffer)){
      syncAllParcelCloudBuffer.push({text:String(text||""),fileName,source:String(source||"")});
      return {queued:true};
    }
    return queueParcelCloudWrite(text,fileName);
  };
  // One immutable parcel population per 3 PM Manila operating cycle.
  window.__badocCloudSaveDailyVolumeSnapshot = async function(snapshot){
    const deadline=Date.now()+20000;
    while(!started && Date.now()<deadline)await new Promise(r=>setTimeout(r,100));
    if(!started)throw Error("Shared cloud sync is not ready.");
    if(uploadLocalDirty||pendingCloudWrites.has("upload"))throw Error("Parcel Count is still syncing; the daily snapshot will retry.");
    if(!snapshot||snapshot.schemaVersion!==1||!snapshot.cycleKey||!Array.isArray(snapshot.rows)||!snapshot.rows.length)
      throw Error("Daily volume snapshot is empty or invalid.");
    const currentState=await state();
    const existingBlob=await get(P.volumeSnapshot);
    if(existingBlob){
      try{
        const existing=JSON.parse(await existingBlob.text());
        if(existing?.cycleKey===snapshot.cycleKey){
          window.__badocVolumeSnapshot=existing;
          try{localStorage.setItem("badoc_daily_volume_snapshot_v1",JSON.stringify(existing))}catch{}
          return {created:false,snapshot:existing};
        }
      }catch(e){console.warn("Existing daily volume snapshot could not be read:",e)}
    }
    // Reuse the existing upload_version field as a shared change signal. This
    // avoids requiring a database schema migration for this app feature.
    const version=Math.max(Date.now(),Number(currentState?.upload_version||0)+1);
    const payload={...snapshot,savedAt:Date.now(),savedBy:deviceId};
    await put(P.volumeSnapshot,new Blob([JSON.stringify(payload)],{type:"application/json"}),"application/json");
    await setState({upload_version:version});
    seen.upload=version;
    seen.volumeSnapshot=version;
    window.__badocVolumeSnapshot=payload;
    try{localStorage.setItem("badoc_daily_volume_snapshot_v1",JSON.stringify(payload))}catch(e){console.warn("Local volume snapshot cache:",e)}
    await announce("volumeSnapshot","save");
    return {created:true,snapshot:payload};
  };

  // Save task-level arrival checkboxes separately from the imported CSV. Use
  // the existing linehaul_version signal so other devices refresh these flags.
  let arrivalFlagsWriteQueue=Promise.resolve();
  window.__badocCloudSaveLinehaulArrivalFlags = function(){
    const run=async()=>{
      const deadline=Date.now()+15000;
      while(!started && Date.now()<deadline){
        await new Promise(r=>setTimeout(r,100));
      }
      if(!started)throw Error("Shared cloud sync is not ready.");
      const flags={};
      (Array.isArray(linehaulTasks)?linehaulTasks:[]).forEach(task=>{
        const id=String(task?.id||"").trim();
        if(id&&!task.blank)flags[id]=task.arrivingInTime===true;
      });
      const version=Date.now()+Math.floor(Math.random()*1000);
      await put(P.linehaulArrivalFlags,new Blob([JSON.stringify(flags)],{type:"application/json"}),"application/json");
      await setState({linehaul_version:version});
      seen.linehaul=version;
      await announce("linehaul","arrival-flags");
      status("Linehaul arrival selections synced");
      return true;
    };
    arrivalFlagsWriteQueue=arrivalFlagsWriteQueue.catch(()=>{}).then(run);
    return arrivalFlagsWriteQueue;
  };

  // Manual CSV uploads and automatic SPX exports all write the same shared
  // Parcel Count object. Serialize every upload write (not just Sync All) so
  // two callers cannot merge against the same stale cloud snapshot.
  let uploadSharedParcelQueue=Promise.resolve();
  function uploadShared(kind,file){
    if(kind!=="upload")return uploadSharedNow(kind,file);
    const next=uploadSharedParcelQueue.catch(()=>{}).then(()=>uploadSharedNow(kind,file));
    uploadSharedParcelQueue=next.catch(()=>{});
    return next;
  }
  async function uploadSharedNow(kind,file){
    const path=kind==="upload"?P.upload:P.linehaul;
    const field=kind==="upload"?"upload":"linehaul";
    const version=Date.now();
    // Protect local Linehaul data from background sync while the cloud write
    // and authoritative state update are being committed.
    if(kind==="upload"){
      pendingCloudWrites.add("upload");
      uploadLocalDirty=true;
      uploadPendingVersion=version;
      try{
        localStorage.setItem("badoc_upload_dirty_v1","1");
        localStorage.setItem("badoc_upload_pending_version_v1",String(version));
      }catch{}
    }else if(kind==="linehaul"){
      pendingCloudWrites.add("linehaul");
      linehaulLocalDirty=true;
      linehaulPendingVersion=version;
      try{
        localStorage.setItem("badoc_linehaul_dirty_v1","1");
        localStorage.setItem("badoc_linehaul_pending_version_v1",String(version));
      }catch{}
    }
    let sharedWriterLease=false;
    try{
    await acquireSharedFileWriterLease();sharedWriterLease=true;

    // Upload Exported is a MULTI-UPLOAD source. Never replace the previous
    // cloud upload with the newest file. Merge the new CSV into the existing
    // cloud CSV and de-duplicate by SPX TN / SLS Tracking Number. This keeps
    // all previous uploads available to every device.
    let payload=file;
    if(kind==="upload"){
      try{
        const readRows=async blob=>{
          if(!blob)return {rows:[],savedAt:0};
          const raw=await blob.text();
          try{const parsed=JSON.parse(raw);if(parsed?.schemaVersion===1&&Array.isArray(parsed.rows))return {rows:parsed.rows,savedAt:Number(parsed.savedAt||0)};}catch(_){}
          return {rows:typeof parseCSV==="function"?parseCSV(raw):[],savedAt:0};
        };
        const old=await get(path),oldPayload=await readRows(old),newPayload=await readRows(file);
        const oldRows=oldPayload.rows,newRows=newPayload.rows;
        if(!newRows.length)throw Error("No processed parcel records found in the new upload.");
        const importedAt=Date.now();
        const stampedOld=oldRows.map(row=>({...row,_badoc_sourceUploadedAt:Number(row?._badoc_sourceUploadedAt||oldPayload.savedAt||importedAt)}));
        const stampedNew=newRows.map(row=>({...row,_badoc_sourceUploadedAt:Number(row?._badoc_sourceUploadedAt||importedAt)}));
        const combined=[...stampedOld,...stampedNew];
        const merged=typeof window.__badocMergeUniqueParcelRows==="function"
          ?window.__badocMergeUniqueParcelRows(combined):combined;
        payload=new Blob([JSON.stringify({schemaVersion:1,recordType:"parcel-records",rows:merged,recordCount:merged.length,savedAt:Math.max(oldPayload.savedAt,importedAt)})],{type:"application/json"});
        status(`Merging processed parcel records • ${merged.length.toLocaleString()} unique SPX TN`);
      }catch(err){console.warn("Processed parcel merge failed:",err);throw err;}
    }

    // Write the merged payload first. Only after success does the DB state
    // become authoritative, so receivers never pull a half-written file.
    await put(path,payload,payload.type||file.type||"text/csv");
    // Retry the authoritative state write. Without this, a temporary DB
    // failure can leave the old false state in place and a background pull
    // may incorrectly clear the local Linehaul task.
    let stateErr=null;
    for(let attempt=0;attempt<3;attempt++){
      try{
        await setState({
          [field+"_exists"]:true,
          [field+"_version"]:version
        });
        stateErr=null;
        break;
      }catch(err){
        stateErr=err;
        await new Promise(r=>setTimeout(r,350*(attempt+1)));
      }
    }
    if(stateErr)throw stateErr;
    if(kind==="upload"){
      uploadLocalDirty=false;
      uploadPendingVersion=0;
      try{
        localStorage.removeItem("badoc_upload_dirty_v1");
        localStorage.removeItem("badoc_upload_pending_version_v1");
      }catch{}
    }else if(kind==="linehaul"){
      linehaulLocalDirty=false;
      linehaulPendingVersion=0;
      try{
        localStorage.removeItem("badoc_linehaul_dirty_v1");
        localStorage.removeItem("badoc_linehaul_pending_version_v1");
      }catch{}
    }
    await announce(kind,"upload");
    seen[field]=version;
    status((kind==="upload"?"Upload":"Linehaul")+" synced");
    }catch(err){
      // Never clear locally uploaded data because cloud sync failed.
      if(kind==="upload"){
        uploadLocalDirty=true;
        uploadPendingVersion=version;
        try{
          localStorage.setItem("badoc_upload_dirty_v1","1");
          localStorage.setItem("badoc_upload_pending_version_v1",String(version));
        }catch{}
        status("Parcel Count sync error — data kept");
      }else if(kind==="linehaul"){
        linehaulLocalDirty=true;
        try{
          localStorage.setItem("badoc_linehaul_dirty_v1","1");
          localStorage.setItem("badoc_linehaul_pending_version_v1",String(version));
        }catch{}
        status("Linehaul sync error — data kept");
      }
      throw err;
    }finally{
      pendingCloudWrites.delete(kind);
      if(sharedWriterLease)await releaseSharedFileWriterLease();
    }
  }

  // Undo the last Upload Exported action in the authoritative cloud file.
  // Only the rows that were actually new in the last upload are removed.
  window.__badocClearAllSharedData=async function(){
    await clearShared("upload");
    await clearShared("linehaul");
  };

  async function clearShared(kind){
    const path=kind==="upload"?P.upload:P.linehaul;
    const field=kind==="upload"?"upload":"linehaul";
    const version=Date.now();
    let sharedWriterLease=false;
    await acquireSharedFileWriterLease();sharedWriterLease=true;
    pendingCloudWrites.add(kind);
    try{
      // A clear is a tombstone. Clear retry markers while holding the same
      // cross-device writer lease used by uploads, so no pending writer can
      // recreate the file between deletion and state publication.
      if(kind==="upload"){
        uploadLocalDirty=false;uploadPendingVersion=0;
        try{localStorage.removeItem("badoc_upload_dirty_v1");localStorage.removeItem("badoc_upload_pending_version_v1")}catch{}
      }else{
        linehaulLocalDirty=false;linehaulPendingVersion=0;
        try{localStorage.removeItem("badoc_linehaul_dirty_v1");localStorage.removeItem("badoc_linehaul_pending_version_v1")}catch{}
      }
      await remove(path);
      if(kind==="linehaul")await remove(P.linehaulArrivalFlags);
      await setState({[field+"_exists"]:false,[field+"_version"]:version});
      await announce(kind,"clear");
      status((kind==="upload"?"Upload":"Linehaul")+" cleared on all devices");
    }finally{
      pendingCloudWrites.delete(kind);
      if(sharedWriterLease)await releaseSharedFileWriterLease();
    }
  }

  // Capture phase makes sure this layer sees the user's action even when the
  // original app handler is registered elsewhere.
  document.getElementById("linehaulCsvFile")?.addEventListener("change",e=>{
    const f=e.target.files?.[0];if(!f||!started)return;
    uploadShared("linehaul",f).catch(err=>{console.error(err);status("Cloud upload failed: "+err.message)});
  },true);

  // Clear the complete Riders Data list on this device and in shared cloud storage.
  // Store an explicit empty JSON array so later cloud pulls retain the empty state.
  window.__badocClearAllRidersDataShared=async function(){
    if(!started)return false;
    pendingCloudWrites.add("settings");
    const version=Date.now();
    const empty=[];
    try{
      ridersData=empty;
      saveLocalRidersBackup(empty);
      const input=document.getElementById("ridersCsvFile");if(input)input.value="";
      if(typeof initRidersData==="function")initRidersData();
      if(typeof renderRiders==="function")renderRiders();
      if(typeof render==="function")render();
      try{window.dispatchEvent(new CustomEvent("badoc:riders-data-updated",{detail:{count:0,source:"cloud-clear"}}))}catch{}
      let lastErr=null;
      for(let attempt=0;attempt<3;attempt++){
        try{
          await put(P.riders,new Blob(["[]"],{type:"application/json"}),"application/json");
          await setState({settings_version:version});
          lastErr=null;
          break;
        }catch(e){lastErr=e;await new Promise(r=>setTimeout(r,600*(attempt+1)));}
      }
      if(lastErr)throw lastErr;
      seen.settings=version;
      await announce("settings","riders-clear-all");
      status("All Riders Data cleared on all devices");
      return true;
    }finally{
      pendingCloudWrites.delete("settings");
    }
  };

  // Sync Riders Data to the same shared Cloud storage. This does not affect Clear All Data.
  document.getElementById("ridersCsvFile")?.addEventListener("change",e=>{
    const f=e.target.files?.[0];if(!f)return;
    (async()=>{
      const hint=document.getElementById("ridersHint");
      try{
        const text=await f.text();
        const parsed=parseCsvText(text);
        if(!Array.isArray(parsed)||!parsed.length)throw Error("No rider rows found");
        ridersData=parsed;
        saveLocalRidersBackup(parsed);
        initRidersData();
        renderRiders();
        if(typeof render==="function")render();
        try{window.dispatchEvent(new CustomEvent("badoc:riders-data-updated",{detail:{count:parsed.length,source:"local-upload"}}))}catch{}
        if(hint)hint.textContent=`Loaded ${parsed.length} riders from ${f.name}. Saving and verifying shared cloud copy…`;
        const result=await window.__badocCloudSaveRidersData(parsed,{source:"csv-upload"});
        if(hint)hint.textContent=`Loaded ${result.rowCount} riders from ${f.name}. Shared cloud copy verified; available on other devices.`;
      }catch(err){
        console.error("Riders sync failed:",err);
        if(hint)hint.textContent="Riders CSV is kept on this device, but cloud sync failed: "+String(err?.message||err)+". Retry the upload after Cloud is connected.";
        status("Riders Data cloud sync failed — local backup kept");
      }
    })();
  },true);

  document.getElementById("clearLinehaul")?.addEventListener("click",()=>{
    if(!started)return;
    setTimeout(()=>clearShared("linehaul").catch(err=>{console.error(err);status("Cloud clear failed: "+err.message)}),250);
  },true);

  // Town settings are synced as a shared file.
  if(typeof saveTownSettings==="function"&&!window.__badocSharedTownSyncV7){
    const original=saveTownSettings;window.__badocSharedTownSyncV7=true;
    saveTownSettings=function(){
      original.apply(this,arguments);
      if(!started)return;
      put(P.settings,new Blob([JSON.stringify(towns)],{type:"application/json"}),"application/json")
        .then(()=>setState({settings_version:Date.now()}))
        .then(s=>announce("settings","update"))
        .catch(e=>console.warn("Town settings sync:",e));
    };
  }

  // Sync the movable town layout and per-group notes to the same shared Cloud state.
  // These are separate files so the existing towns/settings format remains backward compatible.
  if(typeof saveTownLayouts==="function"&&!window.__badocSharedTownLayoutSyncV2){
    const originalLayoutSave=saveTownLayouts;
    window.__badocSharedTownLayoutSyncV2=true;
    let townLayoutSyncQueue=Promise.resolve();
    let townLayoutSyncRevision=0;
    const TOWN_LAYOUT_DIRTY_KEY="badoc_town_layout_dirty_v2";
    async function syncTownLayoutSnapshot(){
      // Wait briefly for cloud initialization if a town was moved during startup.
      const deadline=Date.now()+15000;
      while(!started&&Date.now()<deadline)await new Promise(r=>setTimeout(r,100));
      if(!started)throw Error("Cloud sync is not ready; town layout remains saved locally and will retry.");
      const revision=townLayoutSyncRevision;
      const payload=JSON.stringify(loadTownLayouts()||{});
      await put(P.layout,new Blob([payload],{type:"application/json"}),"application/json");
      // Use a monotonically increasing version so device clock skew cannot make
      // a newer town layout look older to another device.
      const currentState=await state();
      const version=Math.max(Date.now(),Number(currentState?.layout_version||0)+1);
      await setState({layout_version:version});
      seen.layout=version;
      await announce("layout","update");
      if(revision===townLayoutSyncRevision){
        try{
          localStorage.removeItem(TOWN_LAYOUT_DIRTY_KEY);
          localStorage.removeItem("badoc_town_layout_dirty_at_v2");
        }catch{}
        status("Town layout synced to cloud");
      }else{
        // A newer move occurred during the upload; queue another authoritative snapshot.
        return syncTownLayoutSnapshot();
      }
      return true;
    }
    window.__badocSyncTownLayoutNow=async function(){
      townLayoutSyncQueue=townLayoutSyncQueue.catch(()=>{}).then(syncTownLayoutSnapshot);
      try{return await townLayoutSyncQueue}catch(e){
        console.error("Town layout sync failed; local layout preserved:",e);
        try{
          localStorage.setItem(TOWN_LAYOUT_DIRTY_KEY,"1");
          if(!localStorage.getItem("badoc_town_layout_dirty_at_v2"))localStorage.setItem("badoc_town_layout_dirty_at_v2",String(Date.now()));
        }catch{}
        status("Town layout sync failed: "+String(e?.message||e)+" — saved locally, retrying");
        return false;
      }
    };
    saveTownLayouts=function(layouts){
      originalLayoutSave.apply(this,arguments);
      townLayoutSyncRevision++;
      try{
        localStorage.setItem(TOWN_LAYOUT_DIRTY_KEY,"1");
        localStorage.setItem("badoc_town_layout_dirty_at_v2",String(Date.now()));
      }catch{}
      window.__badocSyncTownLayoutNow();
    };
    // Retry unsynced local town moves after the shared client starts and on later fallback polls.
    const previousStart=start;
    start=async function(){
      await previousStart.apply(this,arguments);
      try{if(localStorage.getItem(TOWN_LAYOUT_DIRTY_KEY)==="1")window.__badocSyncTownLayoutNow()}catch{}
    };
    // Keep pending town-layout edits moving to cloud after transient network or
    // startup failures. The dirty flag is cleared only after Storage upload,
    // shared-state version update, and broadcast all succeed.
    const retryPendingTownLayoutSync=()=>{
      try{
        if(started&&localStorage.getItem(TOWN_LAYOUT_DIRTY_KEY)==="1"){
          window.__badocSyncTownLayoutNow();
        }
      }catch(e){console.warn("Town layout retry scheduling failed:",e)}
    };
    __badocEvery(retryPendingTownLayoutSync,5000);
    window.addEventListener("online",retryPendingTownLayoutSync);
    document.addEventListener("visibilitychange",()=>{
      if(document.visibilityState==="visible")retryPendingTownLayoutSync();
    });
  }
  if(typeof saveTownNotes==="function"&&!window.__badocSharedTownNotesSyncV2){
    const originalNotesSave=saveTownNotes;window.__badocSharedTownNotesSyncV2=true;
    window.__badocSyncTownNotesNow=async function(notes){
      if(!started)return false;
      const version=Date.now()+Math.floor(Math.random()*1000);
      const payload=JSON.stringify(notes||{});
      await put(P.riderSelections,new Blob([JSON.stringify({version,notes:notes||{}})],{type:"application/json"}),"application/json");
      try{localStorage.setItem("badoc_rider_selection_version_v1",String(version))}catch{}
      await put(P.notes,new Blob([payload],{type:"application/json"}),"application/json");
      await setState({notes_version:version});
      seen.notes=version;
      await announce("riderSelections","rider-selection");
      await announce("notes","rider-selection");
      status("Rider selection synced");
      return true;
    };
    saveTownNotes=function(notes){
      originalNotesSave.apply(this,arguments);
      if(!started)return;
      window.__badocSyncTownNotesNow(notes).catch(e=>console.warn("Town notes sync:",e));
    };
  }

  async function retryPendingUploadState(){
    if(!uploadLocalDirty)return false;
    try{
      const s=await state();
      const target=Number(uploadPendingVersion||0);
      // Legacy dirty markers may exist without their companion version key.
      // Once the cloud has a versioned authoritative state, release that stale
      // marker and let the normal pull apply either the live file or tombstone.
      if(!target&&Number(s?.upload_version||0)>0){
        uploadLocalDirty=false;
        try{localStorage.removeItem("badoc_upload_dirty_v1");localStorage.removeItem("badoc_upload_pending_version_v1")}catch{}
        return true;
      }
      if(!target)return false;
      // A newer/equal authoritative tombstone wins over an old pending upload.
      // Never turn upload_exists back on after another device cleared the file.
      if(Number(s?.upload_version||0)>=target && !s?.upload_exists){
        uploadLocalDirty=false; uploadPendingVersion=0;
        try{localStorage.removeItem("badoc_upload_dirty_v1");localStorage.removeItem("badoc_upload_pending_version_v1")}catch{}
        return false;
      }
      if(Number(s?.upload_version||0)>=target && s?.upload_exists){
        uploadLocalDirty=false;
        uploadPendingVersion=0;
        try{
          localStorage.removeItem("badoc_upload_dirty_v1");
          localStorage.removeItem("badoc_upload_pending_version_v1");
        }catch{}
        return true;
      }
      await setState({upload_exists:true,upload_version:target});
      uploadLocalDirty=false;
      uploadPendingVersion=0;
      try{
        localStorage.removeItem("badoc_upload_dirty_v1");
        localStorage.removeItem("badoc_upload_pending_version_v1");
      }catch{}
      await announce("upload","upload");
      status("Parcel Count synced");
      return true;
    }catch(e){
      status("Parcel Count sync error — data kept");
      return false;
    }
  }

  async function retryPendingLinehaulState(){
    if(!linehaulLocalDirty)return false;
    try{
      const s=await state();
      const target=Number(linehaulPendingVersion||0);
      if(!target&&Number(s?.linehaul_version||0)>0){
        linehaulLocalDirty=false;
        try{localStorage.removeItem("badoc_linehaul_dirty_v1");localStorage.removeItem("badoc_linehaul_pending_version_v1")}catch{}
        return true;
      }
      if(!target)return false;
      if(Number(s?.linehaul_version||0)>=target && s?.linehaul_exists){
        linehaulLocalDirty=false;
        linehaulPendingVersion=0;
        try{
          localStorage.removeItem("badoc_linehaul_dirty_v1");
          localStorage.removeItem("badoc_linehaul_pending_version_v1");
        }catch{}
        return true;
      }
      await setState({linehaul_exists:true,linehaul_version:target});
      linehaulLocalDirty=false;
      linehaulPendingVersion=0;
      try{
        localStorage.removeItem("badoc_linehaul_dirty_v1");
        localStorage.removeItem("badoc_linehaul_pending_version_v1");
      }catch{}
      await announce("linehaul","upload");
      status("Linehaul synced");
      return true;
    }catch(e){
      status("Linehaul sync error — data kept");
      return false;
    }
  }

  async function start(){
    if(started)return;started=true;
    try{
      supa();
      // Cloud is authoritative. Do not restore persisted uploads on startup.
      // Start empty, then populate only after the cloud state is checked.
      if(!uploadLocalDirty){batches=[];current=null;}
      // If a Linehaul upload was locally marked dirty, preserve it across a
      // temporary sync failure. Otherwise cloud state remains authoritative.
      if(!linehaulLocalDirty)linehaulTasks=[];
      render();renderLinehaul();
      ensureRealtime().catch(e=>console.warn(e));
      setTimeout(async()=>{await retryPendingUploadState();await retryPendingLinehaulState();await applyRiderSelections().catch(()=>{});await pull().catch(()=>{});},150);
      clearInterval(pollTimer);
      pollTimer=__badocEvery(async()=>{await retryPendingUploadState();await retryPendingLinehaulState();await applyRiderSelections().catch(()=>{});await pull().catch(()=>{});},30000);
    }catch(e){console.warn(e);status("Cloud sync unavailable")}
  }

  async function waitForSharedPreferenceSync(){
    if(typeof window.__badocSyncParcelIncomingPreference!=="function")return;
    let timer;
    try{
      await Promise.race([
        Promise.resolve().then(()=>window.__badocSyncParcelIncomingPreference()),
        new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("Incoming linehaul preference refresh exceeded 10 seconds.")),10000);})
      ]);
    }catch(error){
      // This setting is independent of parcel snapshots. Keep the main cloud
      // pull moving and let its own realtime/poll retry refresh the preference.
      console.warn("Shared cloud preference preflight skipped:",error);
    }finally{clearTimeout(timer)}
  }
  window.__badocSharedPullNow=async function(){
    await waitForSharedPreferenceSync();
    await Promise.all([
      retryPendingUploadState().catch(error=>{console.warn("Pending Parcel Count state retry:",error);return false;}),
      retryPendingLinehaulState().catch(error=>{console.warn("Pending Linehaul state retry:",error);return false;})
    ]);
    await applyRiderSelections().catch(error=>console.warn("Shared rider selections refresh:",error));
    await pull();
  };
  if(document.readyState==="loading")
    document.addEventListener("DOMContentLoaded",()=>setTimeout(start,50),{once:true});
  else setTimeout(start,50);
})();
