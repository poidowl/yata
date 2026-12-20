const esc=s=>String(s??"").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
const fmt=v=>Number.isFinite(v)?String(+v.toFixed(4)):"—";
const names={small_steps:"半dB実験",resonance:"響き",sieve:"篩",corpus:"声の手本",parallel:"並列実験",hikkoshi:"引越",kuda:"KUDA"};
const situations={clean:"無加工",tilt:"帯域の偏り",flat:"平坦化",chaos:"帯域の乱れ",candidate:"響き班の調整音"};
const details=(title,obj)=>obj==null?"":`<details><summary>${esc(title)}</summary><pre>${esc(JSON.stringify(obj,null,2))}</pre></details>`;

function player(title,file,m,asr) {
  const seek=(label,t)=>Number.isFinite(t)?`<button data-time="${Math.max(0,t-.18)}">${label} ${t.toFixed(2)} s</button>`:"";
  return `<div class="player"><b>${esc(title)}</b> <small>${m.verdict==="REJECTED_UNKAWAII"?"基本6軸に反応あり":"基本6軸の反応なし"}</small>
    <audio controls preload="none" src="${esc(file)}"></audio>
    ${seek("深い谷",m.worstDipSec)} ${seek("音色変化のピーク",m.peakMotionSec)}
    ${asr?`<p>認識かな「${esc(asr.decoded)}」・ CER ${fmt(asr.cer)}</p>`:""}
    ${details("検出根拠",m.evidence)}</div>`;
}

function dropouts(original) {
  if(!original) return "";
  const {feature,cuts,id}=original;
  return `<details><summary>素材集の元音 ・ ASR ${esc(id)} ・ 脱落 ${esc(feature.deleted)} 字</summary>
    <p>期待「${esc(feature.reading)}」→ 認識「${esc(feature.decoded)}」</p>
    ${cuts.map(c=>`<p>${esc(c.mora)} ・ 推定 ${esc(c.frames[0]*10)}〜${esc(c.frames[1]*10)} ms</p>
    <audio controls preload="none" src="${esc(c.file)}"></audio>`).join("")}</details>`;
}

function stepTitle(m) {
  if(!m.step) return "";
  const s=m.settings;
  if(s.mode==="control") return "無加工";
  if(s.mode==="seam") return "継ぎ目 −0.5 dB";
  return s.hz.join("〜")+" Hz "+(s.db>0?"+":"")+s.db+" dB";
}

function stepPanel(m) {
  if(!m.step) return "";
  const {ranges,joins,unverified,bytes}=m.step;
  const play=(side,start)=>`<button data-side="${side}" data-time="${Math.max(0,start/100-.18)}">${side?"候補":"基準"} ▶</button>`;
  return `<section><p>${esc(m.settings.question)}　${bytes?"部分音の振幅を "+bytes+" 箇所変更":"設計図も音声も基準と一致"}。
    ${unverified?"素材履歴が不足した境界を "+esc(unverified)+" 件見送り。":""}</p>
    ${ranges.length?`<div class="scroll"><table><thead><tr><th>設計図の変更区間</th><th>変更した部分音の範囲</th><th>同じ位置から聴く</th></tr></thead><tbody>
    ${ranges.map(r=>`<tr><td>${r.start*10}〜${r.end*10} ms</td><td>${r.lo}〜${r.hi} Hz</td><td>${play(0,r.start)} ${play(1,r.start)}</td></tr>`).join("")}
    </tbody></table></div>`:""}
    ${joins.length?`<details open><summary>境界の設計上のレベル差（右 − 左）</summary>
    ${joins.map(j=>`<p>${j.boundary*10} ms ・素材 ${esc(j.sources.join(" → "))} ・ ${fmt(j.jump_db)} → ${fmt(j.after_db)} dB</p>`).join("")}</details>`:""}
    <p><a href="axes-steps-${m.i}.html">同じ台詞で実験を横断して測定軸を見る →</a></p>
    ${details("共通ゲインとファイル照合記録",{...m.step,renderer:m.renderer})}</section>`;
}

function panel(row,labels) {
  const {info:m,before,after,reference:r}=row;
  const title=names[m.method]+" "+stepTitle(m)+(situations[m.scenario]??"");
  const corpus=m.method==="corpus";
  const keys=Object.keys(row.delta);
  const fields=keys.map(k=>{
    const a=before.score[k], b=after.score[k], t=r?.measurement.score[k];
    const shift=[a,b,t].every(Number.isFinite)?Math.abs(a-t)-Math.abs(b-t):null;
    const state=row.flips[k]?(after.fired[k]?"反応ありへ":"反応なしへ"):"";
    return {k,a,b,t,shift,state};
  });
  const table=list=>`<div class="scroll"><table><thead><tr><th>測定軸</th><th>基準</th><th>${corpus?"手本":"比較音"}</th><th>差</th>
    ${r?`<th>${r.kind}</th><th>距離の縮小</th>`:""}<th>判定変化</th></tr></thead><tbody>${list.map(({k,a,b,t,shift,state})=>
    `<tr><td><b>${esc(k)}</b>　${esc(labels[k])}</td><td>${fmt(a)}</td><td>${fmt(b)}</td><td>${fmt(row.delta[k])}</td>
    ${r?`<td>${fmt(t)}</td><td>${fmt(shift)}</td>`:""}<td>${state}</td></tr>`).join("")}</tbody></table></div>`;
  const f=m.fs01;
  return `<article hidden><header><small>${esc(m.study)}　/　文 ${m.i}　/　解析 ${m.hz/1000} kHz</small>
    <h2>${esc(title)}　${esc(m.text??m.settings.question)}</h2></header>
    <div class="players">${player(m.method==="sieve"?"補正前":"ぬくみ・基準",row.audio[0],before,m.asr?.base)}
    ${player(corpus?"VOICEVOX":m.method==="sieve"?"補正後":"ぬくみ・候補",row.audio[1],after,m.asr?.candidate)}
    ${r?player(r.kind,r.file,r.measurement):""}</div>
    ${dropouts(m.originalASR)}\n    <h3>何を変えたか</h3>${stepPanel(m)}
    ${f?(f.aligned?`<p>FS01 の同じ位置で ${f.changed} フレームに差。${f.firstMs!=null?"最初の差は "+f.firstMs+" ms。":""}
    周波数 ${f.counts.frequency} ・振幅 ${f.counts.magnitude} ・位相 ${f.counts.phase} ・残差 ${f.counts.residual}（重複あり）</p>`:"<p>FS01 の長さが違うため位置比較を省略。</p>"):""}
    ${m.changed===false?"<p>FS01 は基準と同一。</p>":""}
    ${details("研究条件・処理式",m.settings)}${details("Genesis 側の計測",m.feature)}${details("素材と発話区間の対応（10 ms単位）",m.trace)}${details("認識かなと編集位置",m.asr)}
    <h3>流れと音色、判定が変わった軸</h3>
    <p>差は右の比較音から左の基準を引いた値。${r?"距離の縮小が正なら、その軸で "+r.kind+" に近づいた。":""} — は観測なし。軸ごとに単位が異なります。</p>
    ${table(fields.filter(v=>v.state || !v.k.startsWith("F")))}
    <details><summary>その他の測定軸</summary>${table(fields.filter(v=>!v.state&&v.k.startsWith("F")))}</details>
    <p><a href="axes-${esc(m.group)}.html">同じ実験の全比較で軸の重なりを調べる →</a></p></article>`;
}

export function renderGenesis({rows,labels}) {
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>yata × Genesis</title><style>
body{font:16px/1.6 system-ui;margin:28px auto;padding:0 16px;color:#142f32;background:#f6f5ef;max-width:1100px}
nav,.players{display:flex;align-items:center;gap:12px;flex-wrap:wrap}nav{justify-content:space-between}
h1,h2{font-size:1.35rem}h3{margin-bottom:6px}article{margin-top:18px;background:white;border-radius:16px;padding:18px}
.players{align-items:start}.player{flex:1 1 246px;min-width:0;background:#eff5f4;padding:10px;border-radius:10px}
audio{width:100%;display:block;margin:12px 0}small,a,summary{color:#12605a}summary,button,select{cursor:pointer}
button,select{font:inherit;border:1px solid #a8c3bf;background:white;color:inherit;padding:6px;border-radius:8px;max-width:100%}
button{font-size:.85rem;margin:2px}details{margin:8px 0}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f6f5ef;padding:10px}
.scroll{overflow:auto}table{width:100%;font-size:14px;font-variant-numeric:tabular-nums;border-collapse:collapse}
td,th{padding:8px;border-bottom:1px solid #dce4e2;white-space:nowrap;text-align:right}td:first-child,th:first-child{text-align:left}
</style><nav><h1>yata　×　Genesis</h1><a href="genesis.json">全測定データ</a></nav>
<label>比較を選ぶ　<select>${rows.map((r,i)=>`<option value="${i}">${esc(r.info.group)} ・ ${names[r.info.method]} ${esc(stepTitle(r.info))} ・ 文 ${r.info.i}　${esc(r.info.text)}</option>`).join("")}</select></label>
${rows.map(r=>panel(r,labels)).join("")}
<script>
const select=document.querySelector("select"), all=document.querySelectorAll("article");
const stop=except=>document.querySelectorAll("audio").forEach(a=>{if(a!==except)a.pause()});
select.onchange=()=>{stop();all.forEach((a,i)=>a.hidden=i!==select.selectedIndex)};
for(const audio of document.querySelectorAll("audio")) audio.onplay=()=>stop(audio);
for(const button of document.querySelectorAll("button")) button.onclick=()=>{
 const a=button.dataset.side===undefined?button.closest(".player").querySelector("audio"):button.closest("article").querySelectorAll(".players audio")[Number(button.dataset.side)];a.currentTime=Number(button.dataset.time);a.play();
};
select.onchange();
</script></html>`;
}
