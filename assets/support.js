// Support form → POST /api/support. Opened from the app as
// support.html?from=app&p=iPhone&v=3.1%20(12)&os=26.2#contact — those details are shown and sent along.
(function () {
  var form = document.getElementById('supportForm');
  if (!form) return;
  var err = document.getElementById('sfError');
  var btn = document.getElementById('sfSubmit');
  var params = new URLSearchParams(location.search);
  var fromApp = params.get('from') === 'app';
  var clean = function (v, n) { return (v || '').replace(/[^\w .()\-]/g, '').slice(0, n); };
  var appDevice = fromApp ? [clean(params.get('p'), 20), params.get('v') ? 'AV ' + clean(params.get('v'), 20) : '', params.get('os') ? 'OS ' + clean(params.get('os'), 20) : ''].filter(Boolean).join(' · ') : '';
  if (fromApp) {
    var p = clean(params.get('p'), 20);
    if (/^(iPhone|iPad|Mac)$/.test(p)) form.platform.value = p;
    if (appDevice) { var d = document.getElementById('sfDevice'); d.textContent = 'Sent with your message: ' + appDevice; d.hidden = false; }
  }

  var siteKey = null, widget = null, token = '';
  fetch('/api/support/config').then(function (r) { return r.json(); }).then(function (c) { siteKey = c.turnstileSiteKey; renderWidget(); }).catch(function () {});
  function renderWidget() {
    if (!siteKey) return;
    if (!window.turnstile) { setTimeout(renderWidget, 200); return; }
    if (widget !== null) return;
    widget = window.turnstile.render('#sfTurnstile', {
      sitekey: siteKey, theme: 'dark', appearance: 'interaction-only',
      callback: function (t) { token = t; }, 'expired-callback': function () { token = ''; },
    });
  }
  function show(msg) { err.textContent = msg; err.hidden = !msg; }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    show('');
    var name = form.name.value.trim(), email = form.email.value.trim(), message = form.message.value.trim();
    if (!name) return show('Please enter your name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return show('Please enter a valid email address so I can reply.');
    if (message.length < 10) return show('Please tell me a little more in your message.');
    if (!token) return show('One moment — the “I’m human” check is still finishing. Try again in a few seconds.');
    var platform = form.platform.value;
    var device = appDevice || platform;
    btn.disabled = true; btn.textContent = 'Sending…';
    fetch('/api/support', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name, email: email, topic: form.topic.value, device: device, message: message, website: form.website.value, token: token }),
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (!d.ok) throw new Error(d.error || 'Something went wrong. Please try again.');
      form.hidden = true;
      document.getElementById('sfRef').textContent = d.ref ? '#' + d.ref : '';
      document.getElementById('sfDone').hidden = false;
      document.querySelector('.never-send').hidden = true;
      document.querySelector('.support-form-card > h3').hidden = true;
    }).catch(function (x) {
      show(x.message || 'Something went wrong. Please try again, or email support@armoredvault.app.');
      btn.disabled = false; btn.textContent = 'Send message';
      if (window.turnstile && widget !== null) { window.turnstile.reset(widget); token = ''; }
    });
  });
})();
