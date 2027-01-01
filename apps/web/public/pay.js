// Opens Paddle's checkout for the transaction in ?_ptxn= (made by
// POST /api/billing/checkout, or linked from Paddle's own emails).
(async function () {
  var status = document.getElementById('status');
  try {
    var res = await fetch('/api/billing/paddle');
    if (!res.ok || !window.Paddle) throw new Error('checkout unavailable');
    var config = await res.json();
    if (config.sandbox) window.Paddle.Environment.set('sandbox');
    window.Paddle.Initialize({
      token: config.token,
      checkout: { settings: { displayMode: 'overlay', successUrl: location.origin + '/app?subscribed=1' } },
    });
    if (new URLSearchParams(location.search).has('_ptxn')) status.textContent = 'Opening the checkout…';
    else status.textContent = 'There is nothing to pay here. Choose Upgrade in the app to subscribe.';
  } catch (err) {
    status.textContent = 'The checkout could not load. Turn off any ad blocker for this page and reload it.';
  }
})();
