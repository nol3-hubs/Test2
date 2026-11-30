(function(){
"use strict";
function byId(id){return document.getElementById(id)}
const ALL_DATES_VALUE="__ALL_DATES__";
let lastRenderManilaDayKey="";
function manilaTodayKey(){
  const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Manila",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date());
  const p={};parts.forEach(part=>{if(part.type!=="literal")p[part.type]=part.value});
  return p.year+"-"+p.month+"-"+p.day;
}
function norm(v){return String(v??"").trim().toUpperCase().replace(/\s+/g," ")}
function key(v){return norm(v).replace(/[^A-Z0-9]/g,"")}
// Column names repeat on every row, so normalise each distinct header once instead of
// re-running the regex for every key on every lookup (same result, far fewer string ops).
const HEADER_KEY_CACHE=new Map();
function headerKey(name){
  let k=HEADER_KEY_CACHE.get(name);
  if(k===undefined){k=key(name);if(HEADER_KEY_CACHE.size>5000)HEADER_KEY_CACHE.clear();HEADER_KEY_CACHE.set(name,k)}
  return k;
}
function value(row,names){
  const keys=Object.keys(row||{});
  for(const name of names){
    const k=headerKey(name);let found;
    for(let i=0;i<keys.length;i++){if(headerKey(keys[i])===k){found=keys[i];break}}
    if(found&&String(row[found]??"").trim())return String(row[found]).trim();
  }
  return "";
}
function trackingNumber(row){
  // Prefer the shared SPX normalizer, but keep the row usable when that
  // helper is unavailable or a particular export uses a different header.
  if(typeof window.spxTN==="function"){
    try{
      const normalized=String(window.spxTN(row)||"").trim();
      if(normalized)return normalized;
    }catch(_){}
  }
  return value(row,[
    "SPX TN","SLS Tracking Number","SPX Tracking Number","Tracking Number",
    "Tracking No","Tracking No.","SPX Tracking No","SPX Tracking No.",
    "Shipment Tracking Number","Waybill Number","AWB"
  ]);
}
function esc(v){return String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]))}
function vehicle(v){
  const raw=norm(v),k=key(v);
  const tokens=raw.split(/[^A-Z0-9]+/).filter(Boolean);
  if(tokens.includes("FLEXI")||tokens.includes("FLEX"))return "FLEXI";
  if(["2WH","2W","2WHEEL","2WHEELER","2WHEELERS","TWOWHEEL","TWOWHEELER","MOTORCYCLE","MOTORBIKE"].includes(k)||
     k.includes("2WHEEL")||tokens.includes("2WH")||tokens.includes("2W")||
     (tokens.includes("2")&&tokens.includes("WHEEL"))||tokens.includes("MOTORCYCLE")||tokens.includes("MOTORBIKE"))return "2WH";
  if(["3WH","3WC","3W","3WHEEL","3WHEELER","3WHEELERS","THREEWHEEL","THREEWHEELER","TRICYCLE"].includes(k)||
     k.includes("3WHEEL")||tokens.includes("3WH")||tokens.includes("3WC")||tokens.includes("3W")||
     (tokens.includes("3")&&tokens.includes("WHEEL"))||tokens.includes("TRICYCLE"))return "3WH";
  return "UNKNOWN";
}
const VEHICLE_FIELD_ALIASES=[
  "Vehicle Type","Rider Vehicle Type","Driver Vehicle Type","Vehicle",
  "Vehicle Category","Fleet Type","Driver Type","Rider Type","Vehicle Class",
  "Type of Vehicle","Mode of Transport","Transport Type","Feeder Mode","Driver Group"
];
function riderVehicleValue(row){
  if(!row||typeof row!=="object")return "";
  const recognized=VEHICLE_FIELD_ALIASES.map(name=>value(row,[name])).find(raw=>vehicle(raw)!=="UNKNOWN");
  return recognized||value(row,VEHICLE_FIELD_ALIASES);
}
function riderNameLooseKey(name){
  const raw=String(name??"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toUpperCase();
  const suffixes=new Set(["JR","SR","II","III","IV","V"]);
  const tokens=raw.replace(/[^A-Z0-9]+/g," ").trim().split(/\s+/)
    .filter(token=>token.length>1&&!suffixes.has(token));
  return tokens.length>=2?tokens[0]+tokens[tokens.length-1]:tokens.join("");
}
function activityDate(row,status){
  const names=[];
  if(status.includes("DELIVERED"))names.push("Delivered Time","Delivered Date","Delivery Time");
  else if(status.includes("DELIVERING"))names.push("Delivering Time","Delivering Date","Delivery Start Time");
  else if(status.includes("ONHOLD")||status.includes("ON HOLD"))names.push(
    "OnHold Time","On Hold Time","Pick Up Time","Pickup Time","First Pick Up Time",
    "First Pickup Time","First Pickup DateTime","At Pick Up Time","Pickup Date Time",
    "Pickup Datetime","Pickup Timestamp","Assigned Time","Assignment Time"
  );
  else if(status.includes("RECEIVED"))names.push("Received Time","Current Station Received Time");
  names.push("Scan Time","Scanned Time","Scan Date","Last Scan Time","Date","Received Time","Delivering Time","Delivered Time","OnHold Time","On Hold Time");
  const raw=value(row,names);if(!raw)return "";
  let m=raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if(m)return m[1]+"-"+String(m[2]).padStart(2,"0")+"-"+String(m[3]).padStart(2,"0");
  m=raw.match(/^(\d{4})(\d{2})(\d{2})$/);
  if(m)return m[1]+"-"+m[2]+"-"+m[3];
  let d=null;
  if(/^\d+(\.\d+)?$/.test(raw)){
    const n=Number(raw);
    if(n>100000000000)d=new Date(n);
    else if(n>1000000000)d=new Date(n*1000);
    else if(n>20000&&n<80000)d=new Date(Date.UTC(1899,11,30)+n*86400000);
  }else d=new Date(raw.includes("T")?raw:raw.replace(/\s+/,"T"));
  if(!d||Number.isNaN(d.getTime()))return "";
  try{return new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Manila",year:"numeric",month:"2-digit",day:"2-digit"}).format(d)}catch(_){return ""}
}
function rosterIndexes(){
  const byId=new Map(),byName=new Map(),byLooseName=new Map();
  const rows=typeof ridersData!=="undefined"&&Array.isArray(ridersData)?ridersData:[];
  rows.forEach(r=>{
    const id=String(value(r,["Driver ID","Rider ID","ID","Driver Code"])||"").trim();
    const name=String(value(r,["Driver Name","Rider Name","Name"])||"").trim();
    if(id)byId.set(key(id),r);
    if(name)byName.set(key(name),r);
    const loose=riderNameLooseKey(name);
    if(loose){
      if(!byLooseName.has(loose))byLooseName.set(loose,r);
      else if(key(value(byLooseName.get(loose),["Driver ID","Rider ID","ID"]))!==key(id))byLooseName.set(loose,null);
    }
  });
  return {byId,byName,byLooseName,count:rows.length};
}
function assignmentMap(roster){
  const map=new Map();
  ["badoc","pinili"].forEach(area=>{
    const groups=typeof window.getTownLayout==="function"?window.getTownLayout(area):[];
    const notes=typeof window.getTownNotes==="function"?window.getTownNotes(area):[];
    const columns=[[],[]];(groups||[]).forEach((group,index)=>columns[index%2].push(group));
    let noteIndex=0;
    columns.forEach(column=>column.forEach(group=>{
      const assigned=String(notes[noteIndex++]||"").trim();
      (group||[]).forEach(town=>{const k=norm(town);if(k)map.set(k,assigned)});
    }));
  });
  return map;
}
function build(){
  const source=typeof getParcelCountRows==="function"?getParcelCountRows():(typeof current!=="undefined"&&Array.isArray(current?.rows)?current.rows:[]);
  const sourceRows=Array.isArray(source)?source:[];
  const roster=rosterIndexes(),assignments=assignmentMap(roster);
  const tnKeyOf=row=>key(trackingNumber(row));
  const currentByTn=new Map();
  sourceRows.forEach(row=>{
    const tnKey=tnKeyOf(row);
    if(tnKey&&!currentByTn.has(tnKey))currentByTn.set(tnKey,row);
  });

  // The only eligible population is the Planning Board Assigned Today export
  // captured in the shared cloud ledger. Raw cloud export rows are a migration
  // fallback for a cloud snapshot created before the ledger field existed.
  const ledgerRows=Array.isArray(window.__badocActualScannedAssignedLedgerRows)
    ?window.__badocActualScannedAssignedLedgerRows:[];
  const exportRows=Array.isArray(window.__badocOnholdExportRows)?window.__badocOnholdExportRows:[];
  const today=manilaTodayKey();
  const assignedRows=ledgerRows.length?ledgerRows:exportRows.map(row=>{
    const tn=trackingNumber(row);
    if(!tn)return null;
    const assignedTime=value(row,["Assigned Time","Assigned DateTime","Assign Time","Assignment Time","Assigned At","Assigned Date","Pick Up Time","Pickup Time","Pick Up DateTime","Pickup DateTime"]);
    let assignedDate=today;
    if(assignedTime){
      const match=assignedTime.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
      const slash=assignedTime.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
      if(match)assignedDate=match[1]+"-"+String(Number(match[2])).padStart(2,"0")+"-"+String(Number(match[3])).padStart(2,"0");
      else if(slash){
        let year=Number(slash[3]);if(year<100)year+=2000;
        const first=Number(slash[1]),second=Number(slash[2]);
        const month=first>12?second:first,day=first>12?first:second;
        if(month>=1&&month<=12&&day>=1&&day<=31)assignedDate=String(year)+"-"+String(month).padStart(2,"0")+"-"+String(day).padStart(2,"0");
      }else {
        const parsed=new Date(assignedTime);
        if(!Number.isNaN(parsed.getTime()))assignedDate=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Manila",year:"numeric",month:"2-digit",day:"2-digit"}).format(parsed);
      }
    }
    const rawId=value(row,["Driver ID","Rider ID","Delivery Driver ID","Delivery Rider ID","Last Mile Driver ID","LM Driver ID","Courier ID"]);
    const rawName=value(row,["Driver Name","Rider Name","Delivery Driver Name","Delivery Rider Name","Last Mile Driver Name","LM Driver Name","Courier Name","Driver","Rider"]);
    return {dateKey:assignedDate,trackingNumber:tn,trackingKey:key(tn),riderId:rawId,riderName:rawName,
      town:value(row,["Town Name","Town","Delivery Town","Municipality"]),
      vehicle:value(row,["Vehicle Type","Rider Vehicle Type","Driver Vehicle Type"]),
      orderId:value(row,["Order ID","Shopee Order SN","Order SN","Order Number"]),
      status:value(row,["Parcel Status To","Status To","Status","Parcel Status","Delivery Status","Current Status"]),
      source:"Planning Board Assigned Today"};
  }).filter(Boolean);
  const eligibleByKey=new Map();
  assignedRows.forEach(entry=>{
    const tn=String(entry?.trackingNumber||"").trim();
    const tnKey=String(entry?.trackingKey||key(tn)).trim();
    const dateKey=String(entry?.dateKey||today).trim();
    if(!tn||!tnKey||!dateKey)return;
    const composite=dateKey+"|"+tnKey;
    if(!eligibleByKey.has(composite))eligibleByKey.set(composite,entry);
  });

  // Reuse the Planning Board OnHold classifier with the same assigned-day
  // export rows plus current Parcel Count rows, but do not expand eligibility.
  const assignedRawRows=ledgerRows.length?[]:exportRows;
  const sharedOnholdRows=typeof window.__badocGetOnholdRows==="function"
    ?window.__badocGetOnholdRows([...sourceRows,...assignedRawRows],false):[];
  const onholdRowsByTn=new Map();
  (Array.isArray(sharedOnholdRows)?sharedOnholdRows:[]).forEach(row=>{
    const tnKey=tnKeyOf(row);
    if(tnKey&&!onholdRowsByTn.has(tnKey))onholdRowsByTn.set(tnKey,row);
  });
  const onholdStatusAliases=[
    "Parcel Status To","Status To","TO Status","To Status","Status To (Current)",
    "Status","Parcel Status","Delivery Status","Current Status"
  ];
  sourceRows.forEach(row=>{
    const tnKey=tnKeyOf(row);
    if(!tnKey)return;
    const currentStatus=norm(value(row,onholdStatusAliases))
      .replace(/[_-]+/g," ").replace(/\s+/g," ").trim();
    if(["ONHOLD","ON HOLD","LMHUB ONHOLD","LMHUB ON HOLD"].includes(currentStatus)){
      onholdRowsByTn.set(tnKey,row);
    }
  });

  const records=[];
  // Index the raw export rows by tracking key once (first match wins, like find()).
  const assignedRawByKey=new Map();
  assignedRawRows.forEach(row=>{const k=tnKeyOf(row);if(k&&!assignedRawByKey.has(k))assignedRawByKey.set(k,row)});
  eligibleByKey.forEach(entry=>{
    const tn=String(entry.trackingNumber||"").trim();
    const tnKey=String(entry.trackingKey||key(tn));
    const currentRow=currentByTn.get(tnKey)||null;
    const exportRow=assignedRawByKey.get(tnKey)||null;
    const assignedRow=exportRow||entry;
    // Current Parcel Count supplies the live status. Rider identity, date and
    // assigned-parcel eligibility come only from Planning Board Assigned Today.
    const row={...(assignedRow||{}),...(currentRow||{}),
      "SPX TN":tn,
      "Driver ID":String(entry.riderId||""),
      "Driver Name":String(entry.riderName||"")};
    const rawDriverId=String(entry.riderId||"").trim();
    const rawSourceName=String(entry.riderName||"").trim();
    const invalidDriverValue=v=>/^(?:0+|N\/?A|NONE|NULL|UNKNOWN|UNASSIGNED|-)$/i.test(String(v||"").trim());
    const driverId=invalidDriverValue(rawDriverId)?"":rawDriverId;
    const sourceName=invalidDriverValue(rawSourceName)?"":rawSourceName;
    const riderById=driverId?roster.byId.get(key(driverId))||null:null;
    const riderByExactName=sourceName?roster.byName.get(key(sourceName))||null:null;
    const riderByLooseName=sourceName?roster.byLooseName.get(riderNameLooseKey(sourceName))||null:null;
    const rider=riderById||riderByExactName||riderByLooseName||null;
    const matchedRosterRows=[riderById,riderByExactName,riderByLooseName].filter((row,index,all)=>row&&all.indexOf(row)===index);
    const actualId=driverId||String(value(rider,["Driver ID","Rider ID","ID","Driver Code"])||"").trim();
    const actualName=(driverId&&rider?String(value(rider,["Driver Name","Rider Name","Name"])||"").trim():"")||sourceName||String(value(rider,["Driver Name","Rider Name","Name"])||"").trim();
    const hasScanner=!!(actualId||actualName);
    const riderKey=hasScanner?(actualId?"ID:"+key(actualId):"NAME:"+key(actualName)):"";
    // Use a nonblank recognized vehicle from any ID/name match before falling
    // back to fields on the Assigned Today export.
    const rosterVehicleRaw=matchedRosterRows.map(riderVehicleValue).find(raw=>vehicle(raw)!=="UNKNOWN")||"";
    const vehicleCandidates=[entry.vehicle,rosterVehicleRaw,riderVehicleValue(assignedRow)];
    const vehicleType=vehicleCandidates.map(vehicle).find(type=>type!=="UNKNOWN")||"UNKNOWN";
    const rosterMatched=matchedRosterRows.length>0;
    const town=String(entry.town||value(assignedRow,["Town Name","Town","Delivery Town","Municipality"])||"").trim();
    const assigned=assignments.get(norm(town))||"";
    const assignedRider=assigned?roster.byName.get(key(assigned)):null;
    let comparison="No planned rider";
    if(!hasScanner)comparison="No assigned rider";
    else if(assigned){
      const assignedId=String(assignedRider?.["Driver ID"]||"").trim();
      comparison=actualId&&assignedId?(key(actualId)===key(assignedId)?"Match":"Mismatch"):(key(actualName)===key(assigned)?"Match":"Mismatch");
    }
    const status=value(currentRow||assignedRow,onholdStatusAliases)||String(entry.status||"Unknown");
    const statusNorm=norm(status).replace(/[_-]+/g," ").replace(/\s+/g," ").trim();
    const onhold=onholdRowsByTn.has(tnKey);
    const displayStatus=onhold?"OnHold":status;
    const activityStatusKey=onhold?"ONHOLD":key(status);
    const delivered=!onhold&&statusNorm==="DELIVERED";
    const delivering=!onhold&&statusNorm==="DELIVERING";
    records.push({
      row:row,tn:tn,orderId:String(entry.orderId||value(currentRow||assignedRow,["Order ID","Shopee Order SN","Order SN","Order Number"])||""),
      town:town,townKey:norm(town),actualId:actualId,actualName:actualName||(actualId?"Driver "+actualId:"Unidentified"),
      riderKey:riderKey,hasScanner:hasScanner,vehicle:vehicleType,rosterMatched:rosterMatched,
      rosterVehicleRaw:rosterVehicleRaw,assigned:assigned,
      comparison:comparison,status:displayStatus,onhold:onhold,delivered:delivered,
      delivering:delivering,area:String((currentRow||assignedRow)?._area||"").trim().toUpperCase(),
      date:String(entry.dateKey||today),assignmentDate:String(entry.dateKey||today),
      assignmentRecovered:!!hasScanner,assignmentAttribution:"Planning Board Assigned Today",
      attributionSource:"Planning Board Assigned Today cloud ledger",
    });
  });
  return {records:records,sourceCount:eligibleByKey.size,rosterCount:roster.count};
}
function setNumber(id,n){const el=byId(id);if(el)el.textContent=Number(n||0).toLocaleString()}
function optionList(values,selected,label){
  return '<option value="">'+esc(label)+'</option>'+values.map(v=>'<option value="'+esc(v)+'"'+(String(v)===String(selected)?" selected":"")+'>'+esc(v)+'</option>').join("");
}
function render(){
  const root=byId("actualScannedByRiders");if(!root)return;
  const data=build(),all=data.records;
  const today=manilaTodayKey(),dateSelect=byId("actualScanDate");
  let requestedDate=dateSelect?.value||"";
  if(lastRenderManilaDayKey&&lastRenderManilaDayKey!==today)requestedDate=today;
  if(!requestedDate)requestedDate=today;
  lastRenderManilaDayKey=today;
  const dates=[...new Set([today,...all.map(r=>r.date).filter(Boolean)])].sort().reverse();
  if(dateSelect){
    const chosen=requestedDate===ALL_DATES_VALUE?ALL_DATES_VALUE:(dates.includes(requestedDate)?requestedDate:today);
    dateSelect.innerHTML='<option value="'+ALL_DATES_VALUE+'">All dates</option>'+dates.map(d=>'<option value="'+esc(d)+'">'+esc(d)+'</option>').join("");
    dateSelect.value=chosen;
  }
  const selected={
    date:dateSelect?.value||today,vehicle:byId("actualScanVehicle")?.value||"",
    rider:byId("actualScanRider")?.value||"",town:byId("actualScanTown")?.value||"",compare:byId("actualScanCompare")?.value||"",
    status:byId("actualScanStatus")?.value||"",search:byId("actualScanSearch")?.value||""
  };
  const riderOptions=[...new Map(all.filter(r=>r.hasScanner).map(r=>[r.riderKey,r.actualName])).entries()].sort((a,b)=>a[1].localeCompare(b[1]));
  const towns=[...new Set(all.map(r=>r.town).filter(Boolean))].sort((a,b)=>a.localeCompare(b));
  const statuses=[...new Set(all.map(r=>r.status).filter(Boolean))].sort((a,b)=>a.localeCompare(b));
  const riderSelect=byId("actualScanRider");
  if(riderSelect){riderSelect.innerHTML='<option value="">All riders</option>'+riderOptions.map(x=>'<option value="'+esc(x[0])+'"'+(x[0]===selected.rider?' selected':'')+'>'+esc(x[1])+'</option>').join("");if(riderOptions.some(x=>x[0]===selected.rider))riderSelect.value=selected.rider;}
  [["actualScanTown",towns,selected.town,"All towns"],["actualScanStatus",statuses,selected.status,"All statuses"]].forEach(x=>{
    const el=byId(x[0]);if(!el)return;el.innerHTML=optionList(x[1],x[2],x[3]);if(x[1].includes(x[2]))el.value=x[2];
  });
  const q=norm(selected.search);
  const rows=all.filter(r=>{
    if(selected.date&&selected.date!==ALL_DATES_VALUE&&r.date!==selected.date)return false;
    if(selected.vehicle&&r.vehicle!==selected.vehicle)return false;
    if(selected.rider&&r.riderKey!==selected.rider)return false;
    if(selected.town&&r.town!==selected.town)return false;
    if(selected.compare&&r.comparison!==selected.compare)return false;
    if(selected.status&&r.status!==selected.status)return false;
    if(q&&!([r.actualName,r.actualId,r.tn,r.orderId,r.town,r.assigned,r.status].some(v=>norm(v).includes(q))))return false;
    return true;
  });
  const scanned=rows.filter(r=>r.hasScanner),groups=new Map();
  scanned.forEach(r=>{
    if(!groups.has(r.riderKey))groups.set(r.riderKey,{key:r.riderKey,id:r.actualId,name:r.actualName,vehicle:r.vehicle,count:0,delivered:0,onhold:0,mismatch:0,towns:new Set(),townBreakdown:new Map()});
    const g=groups.get(r.riderKey);g.count++;if(r.delivered)g.delivered++;if(r.onhold)g.onhold++;if(r.comparison==="Mismatch")g.mismatch++;
    if(r.town){
      g.towns.add(r.town);
      const townKey=r.townKey||norm(r.town);
      if(!g.townBreakdown.has(townKey))g.townBreakdown.set(townKey,{town:r.town,count:0,delivered:0,onhold:0,mismatch:0});
      const town=g.townBreakdown.get(townKey);
      town.count++;if(r.delivered)town.delivered++;if(r.onhold)town.onhold++;if(r.comparison==="Mismatch")town.mismatch++;
    }
    if(g.vehicle==="UNKNOWN"&&r.vehicle!=="UNKNOWN")g.vehicle=r.vehicle;
  });
  const riders=[...groups.values()].sort((a,b)=>b.count-a.count||a.name.localeCompare(b.name));
  setNumber("actualScannedParcels",scanned.length);setNumber("actualScannedRiders",riders.length);
  setNumber("actualScanned2WH",riders.filter(r=>r.vehicle==="2WH").length);
  setNumber("actualScanned3WH",riders.filter(r=>r.vehicle==="3WH").length);
  setNumber("actualScannedFlexi",riders.filter(r=>r.vehicle==="FLEXI").length);
  setNumber("actualScannedMismatches",scanned.filter(r=>r.comparison==="Mismatch").length);
  const src=byId("actualScannedSourceStatus");
  if(src)src.textContent=data.sourceCount?data.sourceCount.toLocaleString()+" Planning Board Assigned Today parcels":"No Assigned Today parcels in the shared snapshot";
  const unidentified=rows.filter(r=>!r.hasScanner).length;
  const unclassifiedRiders=riders.filter(r=>r.vehicle==="UNKNOWN").length;
  const rosterMatchedRiders=new Set(scanned.filter(r=>r.rosterMatched).map(r=>r.riderKey)).size;
  const note=byId("actualScannedNote");
  if(note){
    let t=scanned.length.toLocaleString()+" Assigned Today parcel(s) are linked to the rider shown in the Planning Board export.";
    if(unidentified)t+=" "+unidentified.toLocaleString()+" assigned parcel(s) have no rider ID/name and are shown as unattributed.";
    if(unclassifiedRiders){
      t+=" Vehicle type is not classified for "+unclassifiedRiders.toLocaleString()+" rider(s). Shared Riders Data roster: "+
        Number(data.rosterCount||0).toLocaleString()+" rows; "+rosterMatchedRiders.toLocaleString()+" of "+riders.length.toLocaleString()+" assigned riders matched.";
      if(!data.rosterCount)t+=" Upload the current Riders CSV in the Riders Data section to populate vehicle types.";
      else if(!rosterMatchedRiders)t+=" Rider IDs/names did not match the shared roster.";
      else t+=" Check the Vehicle Type values for the matched roster rows.";
    }
    t+=" Rider attribution is based on Planning Board Assigned Today data, not a verified physical scan event.";
    note.textContent=t;
  }
  const riderBody=byId("actualScannedRiderBody");
  if(riderBody)riderBody.innerHTML=riders.length?riders.map(r=>{
    const townRows=[...r.townBreakdown.values()].sort((a,b)=>b.count-a.count||a.town.localeCompare(b.town));
    const townList=townRows.length
      ?'<div class="actual-scan-town-dropdown-list">'+townRows.map(t=>
        '<div class="actual-scan-town-dropdown-item"><div class="actual-scan-town-dropdown-name">'+esc(t.town)+'</div>'+
        '<strong>'+t.count.toLocaleString()+' parcels</strong>'+
        '<small>Delivered '+t.delivered.toLocaleString()+' · Onhold '+t.onhold.toLocaleString()+' · Mismatch '+t.mismatch.toLocaleString()+'</small></div>'
      ).join("")+'</div>'
      :'<div class="actual-scan-town-dropdown-empty">No town data for this rider.</div>';
    return '<tr class="actual-scan-rider-row'+(window.__actualScannedSelectedRider===r.key?" is-selected":"")+'" data-rider-key="'+esc(r.key)+'">'+
      '<td><strong>'+esc(r.name)+'</strong><small style="display:block;color:var(--muted);font-size:9px">'+esc(r.id||"")+'</small></td>'+
      '<td>'+esc(r.vehicle==="UNKNOWN"?"Unknown":r.vehicle)+'</td><td class="num">'+r.count.toLocaleString()+'</td>'+
      '<td class="num">'+r.delivered.toLocaleString()+'</td><td class="num">'+r.onhold.toLocaleString()+'</td>'+
      '<td class="num">'+r.mismatch.toLocaleString()+'</td>'+
      '<td><details class="actual-scan-town-dropdown"><summary>'+r.towns.size.toLocaleString()+' towns <span aria-hidden="true">▾</span></summary>'+townList+'</details></td></tr>';
  }).join(""):'<tr><td colspan="7" class="actual-scan-empty">'+(all.length?"No assigned rider matches these filters.":"No Assigned Today parcels are saved yet. Sync Assigned Today from the Planning Board first.")+'</td></tr>';
  const townMap=new Map();
  rows.forEach(r=>{
    if(!r.townKey)return;
    if(!townMap.has(r.townKey))townMap.set(r.townKey,{town:r.town,assigned:r.assigned,scanners:new Set(),count:0,mismatch:0});
    const g=townMap.get(r.townKey);if(r.hasScanner){g.scanners.add(r.actualName);g.count++}if(r.comparison==="Mismatch")g.mismatch++;
  });
  const townBody=byId("actualScannedTownBody");
  const townRows=[...townMap.values()].sort((a,b)=>a.town.localeCompare(b.town));
  if(townBody)townBody.innerHTML=townRows.length?townRows.map(t=>
    '<tr><td><strong>'+esc(t.town)+'</strong></td><td>'+esc(t.assigned||"Not assigned")+'</td>'+
    '<td>'+esc([...t.scanners].sort((a,b)=>a.localeCompare(b)).join(", ")||"No rider attribution")+'</td>'+
    '<td class="num">'+t.count.toLocaleString()+'</td><td class="num">'+t.mismatch.toLocaleString()+'</td></tr>'
  ).join(""):'<tr><td colspan="5" class="actual-scan-empty">No town scan data for the current filters.</td></tr>';
  const selectedKey=window.__actualScannedSelectedRider||"";
  const chosen=riders.find(r=>r.key===selectedKey);
  const detail=byId("actualScannedDetail");
  if(detail){
    detail.hidden=!chosen;
    if(chosen){
      byId("actualScannedDetailTitle").textContent=chosen.name+" · "+chosen.count.toLocaleString()+" parcels";
      const detailRows=rows.filter(r=>r.riderKey===selectedKey);
      byId("actualScannedDetailBody").innerHTML=detailRows.slice(0,500).map(r=>{
        const cl=r.comparison==="Mismatch"?"mismatch":(r.comparison==="Match"?"match":"unplanned");
        return '<tr><td>'+esc(r.orderId||"—")+'</td><td>'+esc(r.tn)+'</td><td>'+esc(r.town||"—")+'</td>'+
          '<td>'+esc(r.status)+'</td><td>'+esc(r.actualName)+'</td><td>'+esc(r.assigned||"Not assigned")+'</td>'+
          '<td><span class="actual-scan-pill '+cl+'">'+esc(r.comparison)+'</span></td></tr>';
      }).join("")||'<tr><td colspan="7" class="actual-scan-empty">No parcel details.</td></tr>';
      byId("actualScannedDetailNote").textContent=detailRows.length>500?"Showing first 500 of "+detailRows.length.toLocaleString()+" matching parcels.":"Parcel details for the selected rider.";
    }
  }
  root.__actualCsv=rows.map(r=>({
    "Order ID":r.orderId,"SPX Tracking Number":r.tn,"Town":r.town,"Activity Date":r.date,
    "Status":r.status,"Actual Rider":r.actualName,"Actual Rider ID":r.actualId,
    "Vehicle":r.vehicle,"Assigned Rider":r.assigned,"Assignment Result":r.comparison
  }));
}
window.__badocRenderActualScannedByRiders=render;
// Shared read-only data contract for EOD Data: use the same Assigned Today
// parcel cohort and Planning Board rider attribution as the Actual Scanned page.
window.__badocGetActualScannedByRidersData=function(){return build()};
 // The shared-cloud module is loaded earlier in index.html. On a fast connection,
 // its first pull can finish before this page registers the ledger event listener.
 // In that case, read the already-applied cloud snapshot once the history wrapper
 // has also loaded instead of leaving the initial "Waiting" state on screen.
 setTimeout(()=>window.__badocRenderActualScannedByRiders?.(),0);
window.addEventListener("badoc:parcel-data-updated",render);
window.addEventListener("badoc:assigned-today-ledger-updated",function(){
  render();
  if(window.__badocRidersDataCloudFound!==true&&typeof window.__badocReloadSharedRidersData==="function"){
    window.__badocReloadSharedRidersData().then(()=>render()).catch(error=>console.warn("Riders Data cloud refresh:",error));
  }
});
window.addEventListener("badoc:riders-data-updated",render);
let filterInputTimer=0;
// Typing in the search box rebuilt the whole table on every keystroke; wait for a short pause.
document.addEventListener("input",function(e){
  if(!e.target?.closest?.("#actualScannedByRiders .actual-scan-filters"))return;
  clearTimeout(filterInputTimer);
  filterInputTimer=setTimeout(render,150);
});
document.addEventListener("change",function(e){if(e.target?.closest?.("#actualScannedByRiders .actual-scan-filters")){clearTimeout(filterInputTimer);render()}});
document.addEventListener("click",function(e){
  if(e.target?.closest?.("#actualScannedRiderBody .actual-scan-town-dropdown"))return;
  const row=e.target?.closest?.("#actualScannedRiderBody tr[data-rider-key]");
  if(row){window.__actualScannedSelectedRider=row.dataset.riderKey||"";render();return}
  if(e.target?.closest?.("#actualScannedDetailClose")){window.__actualScannedSelectedRider="";render();return}
  if(e.target?.closest?.("#actualScanReset")){
    ["actualScanSearch","actualScanDate","actualScanRider","actualScanVehicle","actualScanTown","actualScanCompare","actualScanStatus"].forEach(id=>{const el=byId(id);if(el)el.value="";});
    window.__actualScannedSelectedRider="";render();return;
  }
  if(e.target?.closest?.("#actualScannedExport")){
    const data=byId("actualScannedByRiders")?.__actualCsv||[];
    if(!data.length){alert("No filtered parcel records to export.");return}
    if(typeof window.download==="function"&&typeof window.csv==="function")window.download("actual-scanned-by-riders.csv",window.csv(data));
    else alert("CSV export is not available in this page.");
  }
});
})();