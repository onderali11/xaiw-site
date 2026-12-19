/* Plan sayfaları ayarı: index.html'deki CONFIG ile aynı bilgileri yaz */
const C={clientId:"1576678371612561469",permissions:"1099783302214",support:"https://discord.gg/Z8WGUAqXJt",
  buy:{pro:"https://www.shopier.com/XaIW/54324414",premium:"https://www.shopier.com/XaIW/54324463"},paid:true}; // satış açık
const invite=C.clientId.startsWith("BURAYA")?C.support:`https://discord.com/oauth2/authorize?client_id=${C.clientId}&permissions=${C.permissions}&scope=bot%20applications.commands`;
const q=s=>document.querySelectorAll(s);
q("[data-invite]").forEach(e=>e.href=invite);
q("[data-support]").forEach(e=>{e.href=C.support;e.target="_blank";e.rel="noopener"});
q("[data-buy]").forEach(e=>{const u=C.buy[document.body.dataset.plan];e.href=u||C.support;e.target="_blank";e.rel="noopener";e.textContent=!C.paid?"Yakında, haber al":u?"Satın al":"Discord'dan satın al"});
q("[data-soon]").forEach(e=>{if(C.paid)e.hidden=true});
document.getElementById("yil").textContent=new Date().getFullYear();
document.getElementById("tema").onclick=()=>{const d=document.documentElement,t=d.dataset.theme==="dark"?"light":"dark";d.dataset.theme=t;try{localStorage.setItem("theme",t)}catch(e){}};
