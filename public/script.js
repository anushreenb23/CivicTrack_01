const $ = id => document.getElementById(id);
let currentUser = null, citizenMap = null, citizenMarker = null, municipalityMap = null, aiModel = null;
let selectedAiCategory = "";
const categories = ["Garbage / Waste","Road damage","Streetlight","Drainage / Waterlogging","Water supply","Public property","Other"];
const statusOptions = ["Submitted","Under Review","In Progress","Resolved","Rejected"];
$("year").textContent = new Date().getFullYear();

async function api(url, options={}) {
 let response;
 try{ response = await fetch(url, options); }
 catch(e){ throw new Error("Cannot reach the server. Start it with 'py app.py' and open http://localhost:3000"); }
 const data = await response.json().catch(()=>({}));
 if (!response.ok) throw new Error(data.error || "Something went wrong.");
 return data;
}
function message(id,text,good=false){const el=$(id);el.textContent=text;el.style.color=good?"#147d62":"#b44b3d";}
function setTab(tab){
 document.querySelectorAll(".tab").forEach(b=>b.classList.toggle("active",b.dataset.tab===tab));
 $("loginForm").classList.toggle("hidden",tab!=="login");
 $("registerForm").classList.toggle("hidden",tab!=="register");
 message("authMessage","");
}
document.querySelectorAll(".tab").forEach(b=>b.addEventListener("click",()=>setTab(b.dataset.tab)));
$("loginForm").addEventListener("submit",async e=>{
 e.preventDefault(); const body=Object.fromEntries(new FormData(e.target));
 try{const d=await api("/api/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});await enterApp(d.user);}
 catch(err){message("authMessage",err.message);}
});
$("registerForm").addEventListener("submit",async e=>{
 e.preventDefault(); const body=Object.fromEntries(new FormData(e.target));
 try{const d=await api("/api/register",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});await enterApp(d.user);}
 catch(err){message("authMessage",err.message);}
});
$("logoutBtn").addEventListener("click",async()=>{await api("/api/logout",{method:"POST"});currentUser=null;$("appView").classList.add("hidden");$("authView").classList.remove("hidden");$("logoutBtn").classList.add("hidden");$("userLabel").textContent="";});
async function enterApp(user){
 currentUser=user;$("authView").classList.add("hidden");$("appView").classList.remove("hidden");$("logoutBtn").classList.remove("hidden");$("userLabel").textContent=user.name;
 const isMunicipality=user.role==="municipality";
 $("citizenView").classList.toggle("hidden",isMunicipality);$("municipalityView").classList.toggle("hidden",!isMunicipality);
 $("roleEyebrow").textContent=isMunicipality?"MUNICIPALITY WORKSPACE":"CITIZEN WORKSPACE";
 $("pageTitle").textContent=isMunicipality?"Municipality dashboard":"Your community dashboard";
 $("pageSubtitle").textContent=isMunicipality?"Review real submissions and manage their progress.":"Report issues and follow what happens next.";
 $("roleChip").textContent=isMunicipality?"Municipality portal":"Citizen portal";
 if(isMunicipality){await loadMunicipality();setTimeout(initMunicipalityMap,100);}
 else {await loadCitizen();setTimeout(initCitizenMap,100);}
}
async function init(){
 try{const d=await api("/api/me");if(d.user)await enterApp(d.user);}catch(e){console.warn(e);}
}
function initCitizenMap(){
 if(citizenMap){citizenMap.invalidateSize();return;}
 citizenMap=L.map("map").setView([15.0,76.0],6);
 L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:19,attribution:"© OpenStreetMap"}).addTo(citizenMap);
 citizenMap.on("click",e=>setCitizenLocation(e.latlng.lat,e.latlng.lng));
}
function setCitizenLocation(lat,lng){
 $("latitude").value=lat;$("longitude").value=lng;
 if(!citizenMap)return;
 if(citizenMarker)citizenMarker.setLatLng([lat,lng]);else citizenMarker=L.marker([lat,lng],{draggable:true}).addTo(citizenMap);
 citizenMarker.on("dragend",()=>{const p=citizenMarker.getLatLng();setCitizenLocation(p.lat,p.lng);});
 citizenMap.setView([lat,lng],16);
 $("locationText").textContent=`Selected: ${lat.toFixed(6)}, ${lng.toFixed(6)} · Getting address…`;
 fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}`).then(r=>r.json()).then(d=>{
  const addr=d.display_name||"";$("address").value=addr;
  $("locationText").textContent=addr?`Selected: ${addr}`:`Selected coordinates: ${lat.toFixed(6)}, ${lng.toFixed(6)}`;
 }).catch(()=>{$("locationText").textContent=`Selected coordinates: ${lat.toFixed(6)}, ${lng.toFixed(6)}`;});
}
$("locateBtn").addEventListener("click",()=>{
 if(!navigator.geolocation){message("reportMessage","Location is not supported by this browser.");return;}
 $("locateBtn").textContent="Finding location…";
 navigator.geolocation.getCurrentPosition(pos=>{
  setCitizenLocation(pos.coords.latitude,pos.coords.longitude);$("locateBtn").textContent="◎ Detect my location";
 },err=>{message("reportMessage",err.code===1?"Please allow location permission in your browser.":"Could not detect location. Tap your location on the map.");$("locateBtn").textContent="◎ Detect my location";},{enableHighAccuracy:true,timeout:15000,maximumAge:0});
});
let clipClassifier = null;
const civicLabels = [
 {text:"a pile of garbage and waste on the street", category:"Garbage / Waste"},
 {text:"an overflowing dustbin with trash", category:"Garbage / Waste"},
 {text:"a pothole or damaged road", category:"Road damage"},
 {text:"a broken street light pole", category:"Streetlight"},
 {text:"a flooded street with waterlogging", category:"Drainage / Waterlogging"},
 {text:"a blocked open drain with dirty water", category:"Drainage / Waterlogging"},
 {text:"a leaking water pipe", category:"Water supply"},
 {text:"damaged public property or a broken bench", category:"Public property"},
 {text:"a normal clean street", category:"Other"}
];

async function getClassifier(){
 if(clipClassifier)return clipClassifier;
 $("aiStatus").textContent="Loading AI model (first time only, may take 1–2 minutes)…";
 const { pipeline } = await import("https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.2");
 clipClassifier = await pipeline("zero-shot-image-classification","Xenova/clip-vit-base-patch32");
 return clipClassifier;
}

$("photo").addEventListener("change", async e => {
 const file = e.target.files[0]; selectedAiCategory = "";
 if(!file){ $("aiPanel").classList.add("hidden"); return; }
 if(file.size > 5*1024*1024){ message("reportMessage","Photo must be 5 MB or smaller."); e.target.value=""; return; }
 const url = URL.createObjectURL(file);
 $("photoPreview").src = url;
 $("aiPanel").classList.remove("hidden");
 $("useAiCategory").classList.add("hidden");
 $("aiLabel").value = "";
 try{
  const clf = await getClassifier();
  $("aiStatus").textContent = "Analysing photo…";
  const out = await clf(url, civicLabels.map(l => l.text));
  out.sort((a,b) => b.score - a.score);
  const top = out[0];
  const match = civicLabels.find(l => l.text === top.label);
  const pct = Math.round(top.score*100);
  if(top.score < 0.35){
   $("aiStatus").textContent = "Not sure what this shows. Please choose the category yourself.";
   return;
  }
  selectedAiCategory = match.category;
  $("aiLabel").value = `${top.label} (${pct}% confidence)`;
  $("aiStatus").textContent = `Looks like: ${top.label} · ${pct}% confidence. Suggested: ${selectedAiCategory}.`;
  $("useAiCategory").classList.remove("hidden");
 }catch(err){
  $("aiStatus").textContent = "AI detection unavailable: " + err.message + " You can still choose a category manually.";
 }
});
$("useAiCategory").addEventListener("click",()=>{if(selectedAiCategory)$("category").value=selectedAiCategory;});
$("reportForm").addEventListener("submit",async e=>{
 e.preventDefault();
 if(!$("latitude").value||!$("longitude").value){message("reportMessage","Please detect your location or tap the map to place a pin.");return;}
 const button=$("submitReport");button.disabled=true;button.textContent="Submitting…";
 try{
  const form=new FormData(e.target);await api("/api/reports",{method:"POST",body:form});
  e.target.reset();$("aiPanel").classList.add("hidden");$("aiLabel").value="";$("address").value="";
  if(citizenMarker){citizenMap.removeLayer(citizenMarker);citizenMarker=null;}
  $("locationText").textContent="Location not selected yet.";message("reportMessage","Your report has been saved successfully.",true);await loadCitizen();
 }catch(err){message("reportMessage",err.message);}
 finally{button.disabled=false;button.textContent="Submit report";}
});
function statusClass(s){return s.toLowerCase().replaceAll(" ","-");}
function safe(s){return String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
function renderCitizenReports(reports){
 $("myTotal").textContent=reports.length;$("myActive").textContent=reports.filter(r=>!["Resolved","Rejected"].includes(r.status)).length;$("myResolved").textContent=reports.filter(r=>r.status==="Resolved").length;
 $("citizenReports").innerHTML=reports.length?reports.map(r=>`<article class="report-item"><div class="report-item-head"><div><h3>${safe(r.title)}</h3><small>${safe(r.category)} · ${new Date(r.created_at+"Z").toLocaleString()}</small></div><span class="status ${statusClass(r.status)}">${safe(r.status)}</span></div><p>${safe(r.description)}</p>${r.ai_label?`<p>AI detected: ${safe(r.ai_label)}</p>`:""}${r.image_path?`<img src="${safe(r.image_path)}" alt="Issue photo">`:""}${r.address?`<p>⌖ ${safe(r.address)}</p>`:`<p>⌖ ${Number(r.latitude).toFixed(5)}, ${Number(r.longitude).toFixed(5)}</p>`}</article>`).join(""):'<div class="empty-state">No reports submitted yet. Your submitted reports will appear here.</div>';
}
async function loadCitizen(){try{const d=await api("/api/reports");renderCitizenReports(d.reports);}catch(e){message("reportMessage",e.message);}}
$("refreshCitizen").addEventListener("click",loadCitizen);
function initMunicipalityMap(){
 if(municipalityMap){municipalityMap.invalidateSize();return;}
 municipalityMap=L.map("municipalityMap").setView([15,76],6);
 L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:19,attribution:"© OpenStreetMap"}).addTo(municipalityMap);
}
let allReports=[];
async function loadMunicipality(){
 try{
  const [r,s]=await Promise.all([api("/api/reports"),api("/api/municipality/summary")]);allReports=r.reports;
  $("allTotal").textContent=s.total;$("allOpen").textContent=s.open;$("allResolved").textContent=s.resolved;
  renderMunicipalityRows();renderMunicipalityPins();
 }catch(e){console.error(e);}
}
function renderMunicipalityRows(){
 const q=$("reportSearch").value.toLowerCase(),status=$("statusFilter").value;
 const rows=allReports.filter(r=>(!status||r.status===status)&&[r.title,r.category,r.citizen_name,r.description].join(" ").toLowerCase().includes(q));
 $("municipalityRows").innerHTML=rows.length?rows.map(r=>`<tr><td><b>${safe(r.title)}</b><small>${safe(r.category)}${r.ai_label?" · AI: "+safe(r.ai_label):""}</small>${r.image_path?`<small><a href="${safe(r.image_path)}" target="_blank" rel="noopener">View photo</a></small>`:""}</td><td>${safe(r.citizen_name)}<small>${safe(r.citizen_email)}</small></td><td>${r.address?`<a href="https://www.openstreetmap.org/?mlat=${r.latitude}&mlon=${r.longitude}#map=17/${r.latitude}/${r.longitude}" target="_blank" rel="noopener">Open map</a>`:`${Number(r.latitude).toFixed(4)}, ${Number(r.longitude).toFixed(4)}`}</td><td>${new Date(r.created_at+"Z").toLocaleDateString()}</td><td><span class="status ${statusClass(r.status)}">${safe(r.status)}</span></td><td><select class="table-select" data-id="${r.id}">${statusOptions.map(s=>`<option ${s===r.status?"selected":""}>${s}</option>`).join("")}</select></td></tr>`).join(""):'<tr><td colspan="6" class="empty-state">No matching reports.</td></tr>';
 document.querySelectorAll(".table-select").forEach(sel=>sel.addEventListener("change",async()=>{
  try{await api(`/api/reports/${sel.dataset.id}/status`,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({status:sel.value})});await loadMunicipality();}
  catch(e){alert(e.message);}
 }));
}
function renderMunicipalityPins(){
 if(!municipalityMap)return;
 if(window.reportMarkers)window.reportMarkers.forEach(m=>municipalityMap.removeLayer(m));
 window.reportMarkers=[];
 allReports.forEach(r=>{
  const marker=L.marker([r.latitude,r.longitude]).addTo(municipalityMap).bindPopup(`<b>${safe(r.title)}</b><br>${safe(r.category)}<br>${safe(r.status)}<br>${safe(r.citizen_name)}`);
  window.reportMarkers.push(marker);
 });
 if(allReports.length){const group=L.featureGroup(window.reportMarkers);municipalityMap.fitBounds(group.getBounds().pad(.15),{maxZoom:14});}
}
$("refreshMunicipality").addEventListener("click",loadMunicipality);
$("reportSearch").addEventListener("input",renderMunicipalityRows);$("statusFilter").addEventListener("change",renderMunicipalityRows);
init();
