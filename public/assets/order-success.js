/* /order/success: THE DELIVERABLE.
 *
 * Polls /api/order-status for the paid audit and renders it at the level the
 * buyer paid for. Confirms the tier, the price and what happens next; collects
 * the site URL when the buyer paid before naming it (pay-first checkout);
 * shows the PDF download and the hosted link the moment they exist; and has a
 * designed state for every way this can end: still running, waiting for a URL,
 * blocked, refunded, clean, failed. External file because script-src is 'self'.
 */
(function(){
  var sid=new URLSearchParams(window.location.search).get('session_id')||'';
  var grade=document.getElementById('grade'), report=document.getElementById('report'), meta=document.getElementById('meta');
  var stGraded=document.getElementById('st-graded'), stReport=document.getElementById('st-report');
  var chipEl=document.getElementById('order-chip'), summary=document.getElementById('order-summary'), urlCard=document.getElementById('url-card');
  var actions=document.getElementById('report-actions');
  function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
  function setChip(cls,text){ if(chipEl){ chipEl.className='chip '+cls+' sev-chip'; chipEl.textContent=text; } }
  function setHead(title, lead){
    var h=document.querySelector('h1'), l=document.querySelector('.lead'), pr=document.getElementById('promise');
    if(h) h.textContent=title;
    if(l) l.innerHTML=lead;
    if(pr && /refund/i.test(lead)) pr.hidden=true;
  }
  function refresh(){ if(window.eliteMotionRefresh) window.eliteMotionRefresh(); }
  function errBlock(title, body, extra){
    return '<div class="la-error"><div class="la-error__mark"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16v.5"/></svg></div>'
      +'<h4>'+title+'</h4><p>'+body+'</p>'+(extra||'')+'</div>';
  }
  function loading(msg){
    return '<div class="card"><div style="display:flex;gap:26px;align-items:center;flex-wrap:wrap">'
      +'<div class="skeleton" style="width:168px;height:168px;border-radius:50%;flex:none"></div>'
      +'<div style="flex:1;min-width:260px;display:grid;gap:11px"><div class="skeleton skeleton-line" style="height:15px"></div><div class="skeleton skeleton-line" style="height:12px"></div><div class="skeleton skeleton-line" style="height:12px"></div><div class="skeleton skeleton-line" style="height:12px"></div></div></div>'
      +'<div class="loadbar" style="margin-top:20px"></div>'
      +'<p style="margin:14px 0 0;font-size:13.5px;color:var(--ink-mut)">'+msg+'</p></div>';
  }

  if(!/^cs_[A-Za-z0-9_]{8,200}$/.test(sid)){
    setChip('chip-warn','No order id');
    grade.classList.add('in'); // Terminal error must not wait for scroll-triggered reveal.
    grade.innerHTML=errBlock('This link has no order on it.',
      'The address is missing the session id Stripe adds after checkout. Open the link in your Stripe receipt, or send us the receipt number and we will find the order.',
      '<a class="btn ghost" href="/#contact">Contact us with your receipt &rarr;</a>');
    refresh(); return;
  }

  /* Order summary: tier, price, site, where the email goes, what happens next. */
  function renderSummary(d){
    if(!summary) return;
    var destination = d.email_hint ? '<b>'+esc(d.email_hint)+'</b>' : 'the address on your receipt';
    var emailLine = d.email_delivery && d.email_delivery.status==='sent' ? 'PDF copy emailed to '+destination
      : d.status==='awaiting_url' ? 'Add your website below to start. The PDF will be sent to '+destination
      : 'PDF email delivery to '+destination+' is pending';
    var emailState = d.email_delivery
      ? (d.email_delivery.status==='sent' ? '<span class="chip chip-ok sev-chip">Email sent</span>'
        : d.email_delivery.status==='skipped' ? '<span class="chip chip-idle sev-chip" title="'+esc(d.email_delivery.detail||'')+'">Email pending: PDF below is your copy</span>'
        : '<span class="chip chip-warn sev-chip" title="'+esc(d.email_delivery.detail||'')+'">Email failed, PDF below</span>')
      : '';
    summary.hidden=false;
    summary.innerHTML='<div class="sum-grid">'
      +'<div><span class="k">Tier</span><b>'+esc(d.tier_label)+(d.hands_on?' <span class="chip chip-info sev-chip" style="margin-left:6px">Hands-on included</span>':'')+'</b></div>'
      +'<div><span class="k">Paid</span><b class="tabular">'+esc(d.amount_display)+'</b></div>'
      +'<div><span class="k">Site</span><b>'+(d.target_url?esc(d.target_url):'<em>not named yet</em>')+'</b></div>'
      +'<div><span class="k">Delivery</span><b>'+emailLine+'.</b> '+emailState+'</div>'
      +'</div>'
      +'<p class="sum-includes"><b>Included:</b> '+esc(d.includes)+'</p>'
      +'<p class="sum-next"><b>What happens next:</b> '+esc(d.status==='awaiting_url' ? 'Enter your website below. The audit starts after you submit it, and we email the report when it is ready.' : d.next)+'</p>';
  }

  function renderActions(d){
    if(!actions) return;
    if(!d.report_url && !d.report_pdf_url){ actions.hidden=true; return; }
    actions.hidden=false;
    actions.innerHTML=(d.report_pdf_url?'<a class="btn" href="'+esc(d.report_pdf_url)+'" target="_blank" rel="noopener">Download the PDF</a>':'')
      +(d.report_url && d.report_url!==d.report_pdf_url?'<a class="btn ghost" href="'+esc(d.report_url)+'" target="_blank" rel="noopener">Open the hosted copy</a>':'')
      +'<button type="button" class="btn ghost" id="copy-link">Copy this page link</button>';
    var cl=document.getElementById('copy-link');
    if(cl) cl.addEventListener('click', function(){
      function ok(){cl.textContent='Link copied'; setTimeout(function(){cl.textContent='Copy this page link';},1500);}
      function manual(){
        cl.textContent='Select and copy the link below';
        var field=document.getElementById('manual-order-link');
        if(!field){field=document.createElement('input');field.id='manual-order-link';field.type='text';field.readOnly=true;field.value=window.location.href;field.setAttribute('aria-label','Private order link to copy');field.style.width='100%';actions.appendChild(field);}
        field.focus();field.select();
      }
      if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(window.location.href).then(ok,manual);}else manual();
    });
  }

  /* Pay-first checkout: the buyer names the site here, once. */
  function renderUrlForm(d){
    if(!urlCard) return;
    urlCard.hidden=false;
    urlCard.innerHTML='<h3>One thing left: which site should we audit?</h3>'
      +'<p>Your payment for the <b>'+esc(d.tier_label)+'</b> ('+esc(d.amount_display)+') is confirmed. Enter the public URL of the app and the audit starts the moment you submit.</p>'
      +'<form id="url-form" novalidate><input id="url-input" type="url" inputmode="url" autocomplete="url" placeholder="https://your-app.com" aria-label="App URL to audit" required />'
      +'<label class="consent" for="url-authorized"><input type="checkbox" id="url-authorized" /><span>I own this site or I am authorised to test it. I have read the <a href="/terms">terms</a> and the <a href="/refunds">refund policy</a>.</span></label>'
      +'<button class="btn" type="submit" id="url-btn">Start the audit &rarr;</button><div id="url-err" class="cf-result err" hidden></div></form>';
    var f=document.getElementById('url-form'), btn=document.getElementById('url-btn'), err=document.getElementById('url-err');
    f.addEventListener('submit', async function(e){
      e.preventDefault();
      var url=(document.getElementById('url-input').value||'').trim();
      var ok=!!(document.getElementById('url-authorized')||{}).checked;
      err.hidden=true;
      if(!url){ err.hidden=false; err.textContent='Enter the URL of the app to audit.'; return; }
      if(!ok){ err.hidden=false; err.textContent='Tick the box to confirm you own this site or are authorised to test it.'; return; }
      var prev=btn.textContent; btn.disabled=true; btn.textContent='Starting...';
      try{
        var r=await fetch('/api/order-url',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({session_id:sid,url:url,authorized:true})});
        var res=await r.json();
        if(res&&res.ok){ urlCard.hidden=true; tries=0; poll(); return; }
        err.hidden=false; err.textContent=(res&&res.error)||'Could not save the URL. Try again.';
      }catch(ex){ err.hidden=false; err.textContent='Could not reach the order service. Try again.'; }
      btn.disabled=false; btn.textContent=prev;
    });
  }

  /* Fix & Verify: Agent Fix Pack, Verify my fixes (same automated audit, same URL), run history, proof link. */
  var fixPanel=document.getElementById('fix-panel'), fixApi='/api/order-fix', fixTimer=null;
  var SEV_ORDER={critical:0,high:1,medium:2,low:3};
  function fmtDate(v){ try{ return new Date(v).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'}); }catch(e){ return String(v||''); } }
  function diffHtml(diff){
    if(!diff) return '';
    var delta=diff.score_delta>0?'+'+diff.score_delta:String(diff.score_delta);
    var rows=diff.findings.map(function(f){
      return '<li><span class="fix-sev">'+esc(f.severity)+'</span><span class="t">'+esc(f.title)+'</span>'
        +(f.state==='fixed'?'<span class="chip chip-ok sev-chip">Fixed</span>':'<span class="chip chip-warn sev-chip">Still open</span>')+'</li>';
    }).join('');
    var added=diff.new_findings.slice().sort(function(a,b){return SEV_ORDER[a.severity]-SEV_ORDER[b.severity];}).map(function(f){
      return '<li><span class="fix-sev">'+esc(f.severity)+'</span><span class="t">'+esc(f.title)+'</span><span class="chip chip-bad sev-chip">New</span></li>';
    }).join('');
    return '<div class="fix-score">'
      +'<div class="lh-cell"><div class="v">'+esc(diff.score_before)+'</div><div class="k">Score then</div></div>'
      +'<div class="lh-cell"><div class="v">'+esc(diff.score_after)+'</div><div class="k">Score now ('+esc(delta)+')</div></div>'
      +'<div class="lh-cell"><div class="v">'+esc(diff.counts.fixed)+'</div><div class="k">Fixed</div></div>'
      +'<div class="lh-cell"><div class="v">'+esc(diff.counts.still_open)+'</div><div class="k">Still open</div></div>'
      +'<div class="lh-cell"><div class="v">'+esc(diff.counts.new)+'</div><div class="k">New</div></div></div>'
      +(rows?'<p class="fix-sub">Original findings</p><ul class="fix-list">'+rows+'</ul>':'<p class="fix-sub">The original report had no findings.</p>')
      +(added?'<p class="fix-sub">New findings</p><ul class="fix-list">'+added+'</ul>':'');
  }
  function proofHtml(path){
    if(!path) return '';
    var full=window.location.origin+path;
    return '<div class="fix-proof"><b>Proof earned.</b> No critical, high or medium findings remain. This public page shows the site, the date verified, the before and after score and how many findings were fixed. It does not show your email.'
      +'<div class="fix-row" style="margin-top:12px"><a class="btn ghost" href="'+esc(path)+'" target="_blank" rel="noopener">Open the proof page</a></div>'
      +'<input type="text" readonly value="'+esc(full)+'" aria-label="Shareable proof link" /></div>';
  }
  function renderFixState(h, latest){
    var status=document.getElementById('fix-status'), btn=document.getElementById('fix-verify');
    var proof=document.getElementById('fix-proof'), result=document.getElementById('fix-result'), hist=document.getElementById('fix-history');
    if(!status||!btn) return;
    status.textContent=h.runs_used+' of '+h.limits.max_runs+' verification runs used'+(h.window_closes_at?' · runs available until '+fmtDate(h.window_closes_at):'')+' · at least '+h.limits.min_spacing_sec+' seconds between runs. Every run, including one that cannot finish, counts.';
    btn.disabled=!h.can_verify;
    btn.textContent='Verify my fixes';
    if(!h.can_verify && h.blocked_reason){ status.textContent+=' '+h.blocked_reason; }
    if(fixTimer){ clearTimeout(fixTimer); fixTimer=null; }
    if(!h.can_verify && h.retry_after_sec){ fixTimer=setTimeout(loadFixHistory, h.retry_after_sec*1000+500); }
    var running=(h.runs||[]).some(function(r){return r.status==='running';});
    if(running && !h.can_verify && !h.retry_after_sec){ fixTimer=setTimeout(loadFixHistory, 10000); }
    proof.innerHTML=proofHtml(h.proof_url);
    var show=latest||(h.runs||[]).filter(function(r){return r.status!=='running';})[0];
    if(show && show.status==='done'){
      result.innerHTML='<p class="fix-sub">Run '+esc(show.run_number)+' · '+esc(fmtDate(show.finished_at||show.started_at))+'</p>'+diffHtml(show.diff);
    } else if(show && show.status==='failed'){
      result.innerHTML='<p class="cf-result err" style="margin:16px 0 0">Run '+esc(show.run_number)+' could not finish: '+esc(show.error||'the audit did not complete')+' Your fixes were not judged; try again once the site answers normally.</p>';
    } else if(running){
      result.innerHTML='<div class="loadbar" style="margin-top:18px"></div><p class="fix-status">A verification run is in progress. This updates itself.</p>';
    } else result.innerHTML='';
    var runs=(h.runs||[]).filter(function(r){return r.status!=='running';});
    hist.innerHTML=runs.length?'<p class="fix-sub">Run history</p>'+runs.map(function(r){
      var line='Run '+r.run_number+' · '+fmtDate(r.finished_at||r.started_at)+' · '
        +(r.status==='done'?r.diff.score_before+' → '+r.diff.score_after+' · '+r.diff.counts.fixed+' fixed, '+r.diff.counts.still_open+' still open, '+r.diff.counts.new+' new'+(r.proof_url?' · proof earned':''):'did not finish');
      return '<details><summary>'+esc(line)+'</summary>'+(r.status==='done'?diffHtml(r.diff):'<p class="fix-status">'+esc(r.error||'')+'</p>')+'</details>';
    }).join(''):'';
  }
  async function loadFixHistory(){
    var err=document.getElementById('fix-err');
    try{
      var r=await fetch(fixApi+'?session_id='+encodeURIComponent(sid)+'&action=history',{cache:'no-store'});
      var h=await r.json();
      if(!r.ok||!h||!h.ok){ if(err){err.hidden=false;err.textContent=(h&&h.error)||'Could not load your verification runs.';} return; }
      if(err) err.hidden=true;
      renderFixState(h);
    }catch(e){ if(err){err.hidden=false;err.textContent='Could not reach the order service. Reload to try again.';} }
  }
  function renderFixPanel(d){
    if(!fixPanel||d.tier!=='fix') return;
    fixPanel.hidden=false;
    fixPanel.innerHTML='<h3>Fix &amp; Verify</h3>'
      +'<ol><li>Download the Agent Fix Pack and give it to your coding agent (Claude Code, Cursor or Codex). It lists every finding worst first with the fix and how to check it. We do not touch your code; your agent applies the fixes.</li>'
      +'<li>When the fixes are live at <b>'+esc(d.target_url)+'</b>, press <b>Verify my fixes</b>. We re-run the same automated audit on the same URL and mark every original finding Fixed or Still open, plus anything new.</li>'
      +'<li>Once no critical, high or medium findings remain, you get a shareable proof page.</li></ol>'
      +'<div class="fix-row"><a class="btn" href="'+fixApi+'?session_id='+encodeURIComponent(sid)+'&amp;action=pack" download>Download Agent Fix Pack</a>'
      +'<button type="button" class="btn ghost" id="fix-verify" disabled>Verify my fixes</button></div>'
      +'<p class="fix-status" id="fix-status">Loading your verification runs...</p>'
      +'<div id="fix-err" class="cf-result err" hidden></div>'
      +'<div id="fix-proof"></div><div id="fix-result" aria-live="polite"></div><div class="fix-history" id="fix-history"></div>';
    var btn=document.getElementById('fix-verify'), err=document.getElementById('fix-err'), result=document.getElementById('fix-result');
    btn.addEventListener('click', async function(){
      btn.disabled=true; btn.textContent='Verifying... about a minute'; err.hidden=true;
      result.innerHTML='<div class="loadbar" style="margin-top:18px"></div><p class="fix-status">Re-running the site-wide audit on '+esc(d.target_url)+'. Keep this page open; if you close it, the result is saved here.</p>';
      try{
        var r=await fetch(fixApi,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({session_id:sid})});
        var res=await r.json().catch(function(){return null;});
        if(r.ok&&res&&res.ok){ renderFixState(res, res.run); refresh(); return; }
        err.hidden=false; err.textContent=(res&&res.error)||'The verification run could not start. Try again.';
      }catch(ex){
        err.hidden=false; err.textContent='Lost contact with the order service. If a run started, its result appears here shortly.';
      }
      loadFixHistory();
    });
    loadFixHistory();
  }

  var tries=0, delay=3000;
  async function poll(){
    tries++;
    try{
      var r=await fetch('/api/order-status?session_id='+encodeURIComponent(sid),{cache:'no-store'});
      // Retry service failures without stranding a buyer on an error page.
      if(r.status>=500 || r.status===429) throw new Error('Order service temporarily unavailable');
      var d=await r.json();
      if(!d||!d.ok){
        setChip('chip-bad','Not found');
        grade.innerHTML=errBlock('We could not load your order.', esc((d&&d.error)||'The order lookup failed.'), '<a class="btn ghost" href="/#contact">Contact us with your receipt &rarr;</a>');
        refresh(); return;
      }
      if(d.status==='pending'){
        setChip('chip-info','Syncing');
        if(tries<40){ grade.innerHTML=loading('Waiting for Stripe to confirm the payment, then the audit starts. This usually takes 30 to 60 seconds.'); refresh(); setTimeout(poll, delay); return; }
        grade.innerHTML=errBlock('We have not confirmed your order yet.',
          'Keep this link and reload it in a few minutes; it is permanent. If it is still empty after an hour, send us the Stripe receipt number and we will finish it by hand or refund it.',
          '<a class="btn ghost" href="/#contact">Send us the receipt number &rarr;</a>');
        refresh(); return;
      }
      var paidStep=document.getElementById('st-paid');
      if(paidStep){
        var paymentConfirmed=['awaiting_url','queued','graded','delivered','blocked'].indexOf(d.status)!==-1;
        paidStep.className=paymentConfirmed?'done':'';
        paidStep.innerHTML=paymentConfirmed?'<b>Paid</b>Payment confirmed.':'<b>Payment</b>'+esc(d.status==='payment_failed'?'Payment failed.':d.status==='refunded'?'Refunded.':d.status==='disputed'?'Disputed.':'Checking status.');
      }
      if(d.status==='payment_failed'){
        setChip('chip-bad','Payment failed');
        setHead('Your payment did not complete.','This order cannot run because payment failed. Check your payment method before trying again.');
        stGraded.className=''; if(stReport)stReport.hidden=true;
        report.hidden=true;
        if(summary) summary.hidden=true;
        if(actions) actions.hidden=true;
        if(urlCard) urlCard.hidden=true;
        grade.innerHTML=errBlock('No report is available for this order.',
          'You can return to checkout to try another payment method. If your bank shows a completed charge, contact us with this order link before paying again.',
          '<a class="btn" href="/#order">Return to checkout &rarr;</a> <a class="btn ghost" href="/#contact">Contact support &rarr;</a>');
        refresh(); return;
      }
      renderSummary(d);
      renderActions(d);
      meta.innerHTML='Order for '+(d.target_url?esc(d.target_url):'a site you have not named yet')+' &middot; '+esc(d.tier_label)+' &middot; '+esc(d.amount_display)+' &middot; order link: '+esc(window.location.href);

      if(d.status==='awaiting_url'){
        setChip('chip-info','Needs your URL');
        setHead('Paid. Tell us which site to audit.','Your '+esc(d.tier_label)+' is paid for. Name the site below and the audit starts immediately; the report lands on this page and in your inbox.');
        stGraded.className=''; renderUrlForm(d);
        grade.innerHTML=''; refresh(); return;
      }
      if(urlCard) urlCard.hidden=true;

      if(d.status==='blocked'){
        setChip('chip-warn',d.refund_requested?'Refund requested':'Refund pending');
        setHead('We could not audit that site.',
          'The scanner could not read '+esc(d.target_url)+' as a normal page. '+(d.refund_requested?'Your refund request has been accepted; completion is not yet confirmed.':'Your full refund is pending. Failed requests are retried automatically.'));
        stGraded.className='now'; if(stReport)stReport.hidden=true;
        grade.innerHTML=errBlock('We could not read '+esc(d.target_url)+', so we will not grade it.',
          esc(d.blocked||d.grade_error||'The site did not answer as a normal page.'),
          '<p style="margin:6px 0 0;font-size:13.5px;color:var(--ink-mut);max-width:52ch">'
          +(d.refund_requested?'Keep this order link for the confirmed refund status. Your bank may take additional time to post the credit.'
                      :'This run qualifies for a full refund under our <a href="/refunds" style="color:var(--accent-ink)">refund policy</a>. Keep this order link; <a href="/#contact">contact us</a> if you need help with the refund.')+'</p>');
        report.hidden=false;
        report.innerHTML='<p style="margin:0;font-size:13.5px;color:var(--ink-mut);line-height:1.65">Common causes: a bot wall or challenge page, a login wall on the home page, or the site being down. Once the public pages answer normally, order again and it will run. Or run it from your own machine, where there is nothing to block: <a href="/#connect" style="color:var(--accent-ink)">connect your agent</a>.</p>';
        refresh(); return;
      }
      if(d.status==='refunded'||d.status==='disputed'){
        setChip('chip-idle',d.status==='refunded'?'Refunded':'Disputed');
        setHead('This order is closed.','The payment was '+esc(d.status)+', so the report is no longer served on this link.');
        stGraded.className=''; if(stReport)stReport.hidden=true;
        grade.innerHTML=errBlock('This order was '+esc(d.status)+'.','The report is no longer available on this link. The free surface scan and the open-source deep audit are both still yours to run.', '<a class="btn ghost" href="/#grade">Run the free scan &rarr;</a>');
        refresh(); return;
      }
      if(d.grade){
        setChip('chip-ok','Report ready');
        setHead('Your report is ready.','Below is everything the site-wide URL audit found on '+esc(d.target_url)+', worst first, with a plain-English line on why each one costs you. The PDF is available at the report link below. '+(d.email_delivery && d.email_delivery.status==='sent'?'The report email was accepted for delivery.':'Email delivery is not yet confirmed; you can download the PDF now.'));
        stGraded.className='done'; if(stReport)stReport.className='done';
        window.renderAuditReport(grade, d.grade, {});
        report.hidden=false;
        var workLabels={pending_scope:'Scope confirmation pending',scoped:'Hands-on audit in progress',report_delivered:'Hands-on report delivered',complete:'Hands-on work complete',unavailable:'Hands-on status temporarily unavailable'};
        var workNext={pending_scope:d.next,scoped:'Your scope is recorded. The hands-on report follows the agreed schedule.',report_delivered:'Your initial hands-on report is recorded as delivered. The Pro walkthrough and re-audit remain tracked until both are completed.',complete:'All required hands-on deliverables are recorded as complete. Contact us with this order link for delivery questions.',unavailable:'Your automated report remains available. Reload this page or contact us with this order link for hands-on progress.'};
        var workState=d.hands_on_state||'pending_scope';
        report.innerHTML=d.hands_on
          ? '<p style="font-family:var(--font-display);font-size:18px;margin:0 0 6px">'+esc(workLabels[workState]||workLabels.unavailable)+'</p><p style="margin:0;font-size:13.5px;color:var(--ink-mut);line-height:1.65">'+esc(workNext[workState]||workNext.unavailable)+'</p>'
          : d.tier==='fix'
          ? '<p style="font-family:var(--font-display);font-size:18px;margin:0 0 6px">Fix &amp; Verify report ready.</p><p style="margin:0;font-size:13.5px;color:var(--ink-mut);line-height:1.65">Your Agent Fix Pack and the Verify my fixes button are below.</p>'
          : '<p style="font-family:var(--font-display);font-size:18px;margin:0 0 6px">Single Run report ready.</p><p style="margin:0;font-size:13.5px;color:var(--ink-mut);line-height:1.65">For a scoped browser assessment with evidence and a fix plan, see the <a href="/#order" style="color:var(--accent-ink)">Deep Audit</a>.</p>';
        renderFixPanel(d);
      }
      else if(d.grade_error){
        var retrying=d.status==='queued' && tries<40;
        setChip(retrying?'chip-info':'chip-bad',retrying?'Retrying':'Scan delayed');
        stGraded.className='now';
        grade.innerHTML=errBlock('The scan could not finish for '+esc(d.target_url)+'.',
          esc(d.grade_error)+(retrying?' We will retry automatically; keep this order link.':' Keep this order link and reload in a few minutes. If it still fails, contact us so we can finish the report or arrange a refund under our refund policy.'),
          '<a class="btn ghost" href="/#contact">Send us this order link &rarr;</a>');
        refresh();
        if(retrying) setTimeout(poll, delay);
      }
      else {
        setChip('chip-info','Running');
        stGraded.className='now';
        grade.innerHTML=loading('Running your site audit: up to eight pages, 30 to 60 seconds. This page updates itself; you do not need to reload.');
        refresh();
        if(tries<40) setTimeout(poll, delay);
      }
      refresh();
    }catch(err){
      if(tries<40) setTimeout(poll, delay);
      else { setChip('chip-bad','Offline');
        grade.innerHTML=errBlock('We could not reach the order service.','Your order is safe and this link is permanent; reload the page to try again.', '<a class="btn ghost" href="">Reload &rarr;</a>');
        refresh(); }
    }
  }
  grade.innerHTML=loading('Waiting for payment confirmation and running your site audit. This usually takes 30 to 60 seconds.');
  poll();
})();
