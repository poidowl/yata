// Self-contained local viewer. Never embed source paths or user-supplied labels.
export function renderAudit({rows,axes,pairs,labels,effectiveDimension,completeMoving}) {
  const data=JSON.stringify({rows,axes,pairs,labels}).replaceAll("<","\\u003c");
  return `<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>yata ・測定軸の重なり</title>
<style>
*{box-sizing:border-box}body{margin:24px auto;padding:0 18px;max-width:940px;background:#f6f5ef;color:#142f32;font:16px/1.65 system-ui}
h1{font-size:1.6rem;margin:8px 0}h2{font-size:1.05rem}small{color:#456267}
section{padding:18px;margin:16px 0;background:white;border:1px solid #cedad8;border-radius:12px}
select,button{padding:8px;background:white;color:inherit;border:1px solid #93aaa8;border-radius:6px;font:inherit;max-width:100%}
button{cursor:pointer}button[aria-pressed=true]{background:#143f43;color:white}button:disabled{opacity:.45}
.flex{display:flex;gap:14px;flex-wrap:wrap}.flex>*{flex:1 1 230px;min-width:0}audio,select{display:block;width:100%}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}td,th{padding:6px;text-align:right;border-bottom:1px solid #deded7}
td:first-child,th:first-child{text-align:left}.scroll{overflow:auto}.p{color:#006858}.n{color:#95401a}strong{font-size:1.3rem}
</style>
<small>yata　/　測定器の応答比較</small><h1>どの変化を一緒に拾ったか</h1>
${rows.length} 比較　・　全比較で観測できた変動軸 ${completeMoving.length}　・　応答の実効次元 ${effectiveDimension?.toFixed(2)??"算出不可"}
<section><div class="flex"><label>軸 A<select id="a"></select></label><label>軸 B<select id="b"></select></label></div>
<p id="stats"></p><div id="groups"></div>
<small>反応の重なりは、各軸の検出がオンとオフの間で切り替わった件数。記述値には判定なし。数値は音の良し悪しを示しません。</small>
<h2 id="listen">試聴</h2><div class="flex"><label>基準<audio controls preload="none" id="base"></audio></label>
<label>比較音<audio controls preload="none" id="after"></audio></label></div>
<p id="values"></p></section>
<section><h2>変化量を比べる</h2><small>比較音 − 基準。＋ と − は変化の向き。行のボタンで音を切り替えます。</small>
<div class="scroll"><table><thead><tr><th>比較</th><th>Δ A</th><th>Δ B</th><th>判定変化</th></tr></thead><tbody id="list"></tbody></table></div></section>
<script>
const {rows,axes,pairs,labels}=${data};
const el=id=>document.getElementById(id), a=el("a"), b=el("b");
const ok=axes.filter(x=>x.observed>0);
for(const box of [a,b]) for(const axis of ok) box.add(new Option(axis.id+"　"+labels[axis.id],axis.id));
const full=new Set(ok.filter(x=>x.moving>=3&&x.observed===rows.length).map(x=>x.id));
const start=pairs.find(p=>full.has(p.a)&&full.has(p.b)&&p.cosine!==null);
a.value=start?.a??"dip"; b.value=start?.b??"contour";
const fmt=v=>Number.isFinite(v)?String(+v.toFixed(5)):"—";
function update(){
 const x=a.value,y=b.value, pair=pairs.find(p=>(p.a===x&&p.b===y)||(p.b===x&&p.a===y));
 el("list").replaceChildren(); el("groups").replaceChildren();
 const common=rows.filter(r=>r.delta[x]!=null&&r.delta[y]!=null);
 el("stats").textContent=x===y?"異なる軸を選んでください":"コサイン類似度　"+fmt(pair?.cosine)+"　｜　共通観測 "+common.length+" 件";
 const groups={"Aのみ":[],"両方":[],"Bのみ":[],"変化なし":[]};
 const buttons=[];
 function play(r){
  el("listen").textContent="試聴　"+r.id;
  el("base").src=r.audio[0]; el("after").src=r.audio[1];
  el("values").textContent=[x,y].map(k=>k+"　"+fmt(r.before.score[k])+" → "+fmt(r.after.score[k])).join("　 / 　");
  for(const btn of buttons) btn.setAttribute("aria-pressed",String(btn.textContent===r.id));
 }
 for(const r of rows){
  const u=r.flips[x],v=r.flips[y],tr=el("list").insertRow();
  const group=u==null||v==null?"—":u?(v?"両方":"Aのみ"):(v?"Bのみ":"変化なし");
  if(groups[group]) groups[group].push(r);
  const btn=document.createElement("button"); buttons.push(btn);btn.textContent=r.id;btn.onclick=()=>play(r);
  tr.insertCell().append(btn);
  for(const k of [x,y]){const cell=tr.insertCell(),d=r.delta[k];cell.textContent=(d>0?"+":"")+fmt(d);cell.className=d>0?"p":d<0?"n":""}
  tr.insertCell().textContent=group;
 }
 for(const [title,items] of Object.entries(groups)){
  const btn=document.createElement("button");btn.disabled=!items.length;btn.textContent=title+" "+items.length;
  let i=0;btn.onclick=()=>play(items[i++%items.length]);el("groups").append(btn);
 }
 play(rows.find(r=>r.id===pair?.witness)??common[0]??rows[0]);
}
a.onchange=b.onchange=update;
for(const audio of document.querySelectorAll("audio"))audio.onplay=()=>{for(const other of document.querySelectorAll("audio"))if(other!==audio)other.pause()};
update();
</script></html>`;
}
