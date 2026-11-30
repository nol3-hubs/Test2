(function(){
  async function probeFirebaseHttps(databaseUrl){
    const base=String(databaseUrl||"").replace(/\/+$/g,"");
    if(!/^https:\/\//i.test(base))throw Error("Firebase databaseURL must use HTTPS.");
    const endpoint=base+"/badoc/__connection_probe__.json?shallow=true&_="+Date.now();
    let response;
    try{
      response=await fetch(endpoint,{method:"GET",cache:"no-store",headers:{Accept:"application/json"}});
    }catch(error){
      const reason=String(error?.message||error||"Network request failed");
      throw Error("Firebase HTTPS probe failed before an HTTP response. "+reason+". Check DNS, firewall, proxy, browser privacy extensions, and Content Security Policy.");
    }
    const body=await response.text().catch(()=>"");
    if(response.status===401||response.status===403){
      throw Error("Firebase HTTPS endpoint is reachable (HTTP "+response.status+"), but the /badoc path denied the probe. Check Realtime Database rules.");
    }
    if(!response.ok){
      throw Error("Firebase HTTPS endpoint responded with HTTP "+response.status+". "+body.slice(0,240));
    }
    return "HTTPS endpoint reachable (HTTP "+response.status+")";
  }

  async function probeSharedStateRest(databaseUrl){
    const base=String(databaseUrl||"").replace(/\/+$/g,"");
    const endpoint=base+"/badoc/rows/badoc_shared_state/1.json?shallow=true&_="+Date.now();
    let response;
    try{
      response=await fetch(endpoint,{method:"GET",cache:"no-store",headers:{Accept:"application/json"}});
    }catch(error){
      throw Error("Shared-state HTTPS read could not reach the database: "+String(error?.message||error||"network error"));
    }
    const body=await response.text().catch(()=>"");
    if(response.status===401||response.status===403){
      throw Error("Shared-state REST read denied (HTTP "+response.status+"). The database rules require read access or authentication for /badoc/rows/badoc_shared_state/1.");
    }
    if(!response.ok){
      throw Error("Shared-state REST read returned HTTP "+response.status+": "+body.slice(0,220));
    }
    let value=null;
    try{value=body?JSON.parse(body):null}catch{throw Error("Shared-state REST read returned invalid JSON.");}
    if(value===null)return {exists:false,message:"REST HTTP "+response.status+"; shared-state row 1 is missing at /badoc/rows/badoc_shared_state/1."};
    if(typeof value!=="object"||Array.isArray(value))return {exists:false,message:"REST HTTP "+response.status+"; shared-state path exists but is not a row object."};
    return {exists:true,message:"REST HTTP "+response.status+"; shared-state row 1 is readable."};
  }

  function formatFirebaseDiagnostics(){
    const diag=window.BadocCloud.getConnectionDiagnostics?.()||{};
    const sdk=Array.isArray(diag.sdkLogs)?diag.sdkLogs.slice(-8):[];
    const csp=Array.isArray(diag.cspBlocks)?diag.cspBlocks.slice(-8):[];
    return [
      "Transport: "+String(diag.transport||"unknown"),
      "Connection state: "+String(diag.connected),
      sdk.length?"Firebase SDK: "+sdk.join(" | "):"Firebase SDK: no matching transport log captured",
      csp.length?"Browser CSP: "+csp.join(" | "):"Browser CSP: no blocked request recorded"
    ].join("; ");
  }

  async function runCloudTest(){
    const btn=document.getElementById("cloudTestBtn"),out=document.getElementById("cloudTestResult");
    if(btn)btn.disabled=true;
    if(out)out.textContent="Testing…";
    try{
      const cfg=window.BADOC_SHARED_CONFIG||{};
      if(!window.BadocCloud)throw Error("Cloud library is not loaded");
      if(!cfg.url)throw Error("Cloud database URL is missing");
      if(!cfg.key)throw Error("Cloud key is missing");

      const c=window.BadocCloud.createClient(cfg.url,cfg.key,{
        auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}
      });

      const httpsProbe=await probeFirebaseHttps(cfg.url);
      const sharedRest=await probeSharedStateRest(cfg.url);
      if(!sharedRest.exists)throw Error(httpsProbe+"; "+sharedRest.message);
      if(typeof window.BadocCloud.waitForConnection!=="function")throw Error(httpsProbe+"; "+sharedRest.message+"; Firebase SDK connection diagnostics are not available in this build. Refresh the dashboard and retry.");
      try{
        await window.BadocCloud.waitForConnection(15000);
      }catch(error){
        throw Error(httpsProbe+"; "+sharedRest.message+"; "+String(error?.message||error)+"; "+formatFirebaseDiagnostics());
      }

      let sharedState;
      try{
        sharedState=await c.from("badoc_shared_state").select("*").eq("id",1).maybeSingle();
      }catch(error){
        throw Error(httpsProbe+"; "+sharedRest.message+"; Shared-state SDK read threw: "+String(error?.message||error)+"; "+formatFirebaseDiagnostics());
      }
      if(sharedState.error)throw Error("Shared state row read: "+(sharedState.error.message||sharedState.error)+"; "+sharedRest.message+"; "+formatFirebaseDiagnostics());
      if(!sharedState.data)throw Error(sharedRest.message+"; Firebase SDK returned no shared-state record.");

      const bucket="exported-files";
      const listed=await c.storage.from(bucket).list("current",{limit:10});
      if(listed.error)throw Error("Bucket access: "+(listed.error.message||listed.error));

      const path="current/.cloud-connection-test.txt";
      const body=new Blob(["BADOC cloud connection test "+Date.now()],{type:"text/plain"});

      const up=await c.storage.from(bucket).upload(path,body,{
        contentType:"text/plain",upsert:true,cacheControl:"0"
      });
      if(up.error)throw Error("Upload permission: "+(up.error.message||up.error));

      const dl=await c.storage.from(bucket).download(path);
      if(dl.error)throw Error("Download permission: "+(dl.error.message||dl.error));

      const rm=await c.storage.from(bucket).remove([path]);
      if(rm.error)throw Error("Delete permission: "+(rm.error.message||rm.error));

      const ch=c.channel("badoc-cloud-test-"+Date.now());
      let rt="timeout";
      await new Promise(resolve=>{
        let done=false;
        const finish=v=>{if(done)return;done=true;rt=v;resolve()};
        const timer=setTimeout(()=>finish("timeout"),3500);
        ch.subscribe(s=>{
          if(s==="SUBSCRIBED"){clearTimeout(timer);finish("OK")}
          else if(s==="CHANNEL_ERROR"){clearTimeout(timer);finish("channel error")}
          else if(s==="TIMED_OUT"){clearTimeout(timer);finish("timeout")}
        });
      });
      try{await c.removeChannel(ch)}catch{}

      if(out)out.textContent="CONNECTED ✓  "+httpsProbe+"  "+sharedRest.message+"  Firebase SDK ✓  Bucket ✓  Upload ✓  Download ✓  Delete ✓  Realtime: "+rt;
    }catch(e){
      console.error("Cloud test failed:",e);
      if(out)out.textContent="FAILED ✕  "+(e?.message||String(e));
    }finally{
      if(btn)btn.disabled=false;
    }
  }

  function bind(){
    document.getElementById("cloudTestBtn")?.addEventListener("click",runCloudTest);
  }
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",bind,{once:true});
  else bind();
})();
