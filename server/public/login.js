'use strict';
(function () {
  var creating = false;
  var $ = function (id) { return document.getElementById(id); };
  function setMode(create) {
    creating = create;
    $('codeRow').hidden = !create;
    $('code').required = create;
    $('go').textContent = create ? 'Create account' : 'Sign in';
    $('toggle').textContent = create ? 'Already have an account? Sign in' : 'New here? Create an account';
    $('pin').autocomplete = create ? 'new-password' : 'current-password';
    $('msg').textContent = '';
  }
  $('toggle').addEventListener('click', function () { setMode(!creating); });
  $('form').addEventListener('submit', function (e) {
    e.preventDefault();
    var pin = $('pin').value;
    if (!/^\d{4}$/.test(pin)) { $('msg').textContent = 'PIN must be 4 digits.'; return; }
    $('go').disabled = true;
    $('msg').textContent = '';
    var body = { name: $('name').value.trim(), pin: pin };
    if (creating) body.code = $('code').value.trim();
    fetch(creating ? '/ecloset/register' : '/ecloset/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'same-origin'
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (r.ok) { location.replace('/'); return; }
        $('msg').textContent = j.error || 'Something went wrong. Try again.';
      });
    }).catch(function () {
      $('msg').textContent = 'Can’t reach eCloset. Check your connection.';
    }).then(function () { $('go').disabled = false; });
  });
})();
