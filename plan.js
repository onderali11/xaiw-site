/* Plan sayfaları ayarı: index.html'deki CONFIG ile aynı bilgileri yaz */
const C={clientId:"BURAYA_DISCORD_CLIENT_ID",permissions:"8",support:"https://discord.gg/Z8WGUAqXJt",
  buy:{pro:"",premium:""}}; // Shopier ürün linklerini buraya yaz
const invite=C.clientId.startsWith("BURAYA")?C.support:`https://discord.com/oauth2/authorize?client_id=${C.clientId}&permissions=${C.permissions}&scope=bot%20applications.commands`;
const q=s=>document.querySelectorAll(s);
q("[data-invite]").forEach(e=>e.href=invite);
q("[data-support]").forEach(e=>{e.href=C.support;e.target="_blank";e.rel="noopener"});
q("[data-buy]").forEach(e=>{const u=C.buy[document.body.dataset.plan];e.href=u||C.support;e.target="_blank";e.rel="noopener";e.textContent=u?"Satın al":"Discord'dan satın al"});
document.getElementById("yil").textContent=new Date().getFullYear();
document.getElementById("tema").onclick=()=>{const d=document.documentElement,t=d.dataset.theme==="dark"?"light":"dark";d.dataset.theme=t;try{localStorage.setItem("theme",t)}catch(e){}};
