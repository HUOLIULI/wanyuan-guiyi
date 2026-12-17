export const MOBILE_SHELL = `<style id="wy-mobile-shell">
/* 平板宽度仍用表格，但保证每行链接有 32px 可点高度；到手机上再整表转卡片。 */
/* LX 音乐网页版的底部播放器在手机上按桌面宽度算（390 下实际 422），右侧按钮会被裁掉 */
@media (max-width:900px){
  #player-footer{width:100vw!important;max-width:100vw!important;box-sizing:border-box!important;padding-left:12px!important;padding-right:12px!important}
  #player-footer *{min-width:0!important}
  #player-song-info{width:100%!important;max-width:100%!important;padding-right:0!important}
}
@media (min-width:641px) and (max-width:900px){
  .wy-table-scroll td a,.wy-table-scroll td button{display:inline-flex;align-items:center;min-height:32px;padding:0 5px}
}
@media (max-width:640px){
  html{-webkit-text-size-adjust:100%}
  body{max-width:100%;overflow-x:hidden}
  img,video,canvas{max-width:100%;height:auto}
  .wy-table-scroll{max-width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain}
  .wy-table-scroll>table{min-width:640px}
  .wy-table-hint{display:block;margin:6px 0 2px;color:#8b93a7;font:12px/1.5 -apple-system,system-ui,sans-serif}
  .wy-table-hint:before{content:"↔ ";color:#7dd3fc}
  /* 有表头的普通数据表在手机上直接变卡片：不横向拖、不把「操作」挤成竖排 */
  .wy-back{display:inline-block;margin:10px 0;color:#7dd3fc;font:13px/1.5 -apple-system,system-ui,sans-serif;text-decoration:none}
  .wy-back:before{content:"← "}
  .wy-table-scroll>table.wy-card-table{min-width:0;width:100%}
  .wy-card-table thead,.wy-card-table .wy-head-row{display:none}
  .wy-card-table tbody tr{display:block;border:1px solid rgba(128,128,128,.28);border-radius:10px;padding:10px 12px;margin:8px 0;background:rgba(128,128,128,.05)}
  .wy-card-table tbody td{display:flex;align-items:baseline;gap:10px;border:0;padding:2px 0;white-space:normal;word-break:break-word;text-align:left}
  .wy-card-table tbody td:before{content:attr(data-label);flex:0 0 56px;font-size:11px;font-weight:400;opacity:.62}
  .wy-card-table tbody td:first-child{padding-bottom:4px;font-size:15px;font-weight:650}
  .wy-card-table tbody td:first-child:before{display:none}
  .wy-card-table tbody td a{display:inline-block;min-height:32px;line-height:32px;padding:0 5px}
  input,select,textarea{font-size:16px!important}
  a,button,[role=button]{touch-action:manipulation}
}
</style><script>(function(){function decorate(){var ts=document.querySelectorAll('.wy-table-scroll>table');for(var i=0;i<ts.length;i++){var t=ts[i];var ths=t.querySelectorAll('thead th');var all=t.querySelectorAll('tr');var data=[];var hs=[];for(var x=0;x<ths.length;x++)hs.push((ths[x].textContent||'').trim());if(hs.length){for(var y=0;y<all.length;y++){if(all[y].parentNode&&all[y].parentNode.tagName==='TBODY')data.push(all[y]);}}else{var first=all[0];if(!first)continue;var fh=first.querySelectorAll('th');if(!fh.length)continue;for(var z=0;z<fh.length;z++)hs.push((fh[z].textContent||'').trim());first.className+=' wy-head-row';for(var a=1;a<all.length;a++)data.push(all[a]);}if(hs.length<2||!data.length)continue;var ok=true;for(var b=0;b<data.length;b++){var tds=data[b].children;if(tds.length!==hs.length||data[b].querySelector('[colspan]')){ok=false;break;}}if(!ok)continue;for(var c=0;c<data.length;c++){var cells=data[c].children;for(var d=0;d<cells.length;d++)cells[d].setAttribute('data-label',hs[d]||'');}t.className+=' wy-card-table';if(!document.querySelector('.wy-back')&&document.body&&!/返回控制台/.test(document.body.innerText||'')){var back=document.createElement('a');back.className='wy-back';back.href='/';back.textContent='返回控制台';document.body.insertBefore(back,document.body.firstChild);}}}function mark(){var ws=document.querySelectorAll('.wy-table-scroll');for(var i=0;i<ws.length;i++){var w=ws[i];if(w.querySelector('.wy-card-table'))continue;if(w.scrollWidth<=w.clientWidth+8)continue;var p=w.previousElementSibling;if(p&&p.className==='wy-table-hint')continue;var h=document.createElement('div');h.className='wy-table-hint';h.textContent='表格可左右滑动查看';w.parentNode.insertBefore(h,w);}}function wrap(){var ts=document.querySelectorAll('table');for(var i=0;i<ts.length;i++){var t=ts[i];if(t.parentElement&&t.parentElement.classList&&t.parentElement.classList.contains('wy-table-scroll'))continue;var w=document.createElement('div');w.className='wy-table-scroll';t.parentNode.insertBefore(w,t);w.appendChild(t);}setTimeout(function(){decorate();mark();},60);}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',wrap);else wrap();window.addEventListener('resize',function(){setTimeout(mark,120)});})();</script>`;

/** 只注入手机兜底，不碰路径。用于没开 bridgeRewrite 的第三方页面。 */
export function injectMobileShell(html) {
  let out = String(html);
  // 没有 viewport 的老页面在手机上会按 980px 排版，补一个；有的就不动。
  if (!/<meta[^>]+name=["']viewport["']/i.test(out)) {
    out = out.replace(/<head([^>]*)>/i, `<head$1><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">`);
  }
  if (!/wy-mobile-shell/.test(out)) {
    out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, `${MOBILE_SHELL}</body>`) : out + MOBILE_SHELL;
  }
  return out;
}
