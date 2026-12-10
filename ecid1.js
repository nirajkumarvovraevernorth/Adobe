(function () {

  'use strict';

  // Config
  var DEBUG = true;
  var ALLOY_WAIT_TRIES = 100;      // 100 x 50ms = up to 5s waiting for Alloy to load
  var ALLOY_CALL_TIMEOUT_MS = 3000; // max wait for appendIdentityToUrl before navigating without decoration
  var CLICK_WAIT_MS = 3000;         // max wait on a click for the ECID, if it is not ready yet

  // Ownership handshake: a site counts as one of yours when its copy of this script answers a ping.
  var PING_TYPE = 'adobe-ecid-ping';
  var ACK_TYPE = 'adobe-ecid-ack';
  var OWNERSHIP_TIMEOUT_MS = 4000;
  var PING_INTERVAL_MS = 150;

  var ecidReady = false;
  var alloyReady = false;
  var ownershipPending = {};   // origin -> promise<boolean>
  var ownershipResults = {};   // origin -> boolean, once resolved

  function log() {
    if (DEBUG && window.console) console.log.apply(console, ['[ECID FIX]'].concat([].slice.call(arguments)));
  }

  function warn() {
    if (DEBUG && window.console) console.warn.apply(console, ['[ECID FIX]'].concat([].slice.call(arguments)));
  }

  function getAlloy() {
    return typeof window.alloy === 'function' ? window.alloy : null;
  }

  // Rejects if the promise does not settle within ms, so a hung Alloy call can never block a click.
  // ms === null means no timer (used for the background identity request).
  function withTimeout(value, ms) {
    if (ms === null) return Promise.resolve(value);

    return new Promise(function (resolve, reject) {
      var settled = false;
      var timer = setTimeout(function () {
        if (!settled) { settled = true; reject(new Error('Alloy call timed out')); }
      }, ms);

      Promise.resolve(value).then(function (v) {
        if (!settled) { settled = true; clearTimeout(timer); resolve(v); }
      }, function (err) {
        if (!settled) { settled = true; clearTimeout(timer); reject(err); }
      });
    });
  }

  // Always returns a promise; never throws synchronously.
  function callAlloy(command, options, timeoutMs) {
    var alloy = getAlloy();
    if (!alloy) return Promise.reject(new Error('Alloy is not available'));

    try {
      var result = options === undefined ? alloy(command) : alloy(command, options);
      return withTimeout(result, timeoutMs === undefined ? ALLOY_CALL_TIMEOUT_MS : timeoutMs);
    } catch (err) {
      return Promise.reject(err);
    }
  }

  function waitForAlloy(callback) {
    var retries = ALLOY_WAIT_TRIES;

    (function check() {
      if (getAlloy()) {
        alloyReady = true;
        callback();
      } else if (retries-- > 0) {
        setTimeout(check, 50);
      } else {
        warn('Alloy not found after waiting; same-site links will navigate without ECID');
      }
    })();
  }

  var identityRequest = null;   // the single getIdentity request, kept until it settles

  // Starts getIdentity once. It has no timer, so ecidReady is set whenever Alloy answers,
  // even if that is after a click has already gone out. Resolves true/false; never rejects.
  function preloadECID() {
    if (identityRequest) return identityRequest;

    var started = Date.now();

    identityRequest = callAlloy('getIdentity', undefined, null).then(function (result) {
      var ecid = result && result.identity && result.identity.ECID;

      if (ecid) {
        ecidReady = true;
        log('ECID ready after ' + (Date.now() - started) + ' ms');
      } else {
        warn('ECID missing from identity response');
      }
      return ecidReady;
    }).catch(function (err) {
      warn('getIdentity failed:', err && err.message ? err.message : err);
      identityRequest = null;   // allow a retry on the next click
      return false;
    });

    return identityRequest;
  }

  // Resolves with the decorated URL, or the original URL if decoration fails. Never rejects.
  function decorateUrl(href) {
    return callAlloy('appendIdentityToUrl', { url: href }).then(function (result) {
      return (result && typeof result.url === 'string' && result.url) ? result.url : href;
    }).catch(function (err) {
      warn('appendIdentityToUrl failed; navigating without ECID:', err && err.message ? err.message : err);
      return href;
    });
  }

  // Navigates in the same tab, or opens a new one when the link targets one.
  function navigate(href, target) {
    if (target && target !== '_self') {
      var win = window.open(href, target);
      if (!win) warn('Popup blocked, could not open', href);
      return;
    }
    window.location.href = href;
  }

  // Adds the ECID to the URL when Alloy is available, then navigates. Always navigates.
  function decorateAndGo(href, target) {
    // Usually ready already. If not, wait a bounded time, then navigate without it.
    var ready = ecidReady
      ? Promise.resolve(true)
      : withTimeout(preloadECID(), CLICK_WAIT_MS).catch(function () {
          warn('ECID not ready within ' + CLICK_WAIT_MS + ' ms; navigating without waiting for it');
          return false;
        });

    ready
      .then(function () { return decorateUrl(href); })
      .then(function (finalUrl) { navigate(finalUrl, target); }, function (err) {
        warn('Navigation fallback:', err && err.message ? err.message : err);
        navigate(href, target);
      });
  }

  // Loads the other site's homepage in a hidden, sandboxed iframe and pings it until its copy
  // of this script acknowledges with the same nonce. Resolves true only on that acknowledgement.
  function probeOrigin(origin) {
    return new Promise(function (resolve) {
      var nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
      var iframe = document.createElement('iframe');
      var settled = false;
      var pingTimer = null;
      var timeoutTimer = null;

      function onMessage(event) {
        if (event.source !== iframe.contentWindow) return;
        var data = event.data;
        if (data && data.type === ACK_TYPE && data.nonce === nonce) finish(true);
      }

      function ping() {
        if (iframe.contentWindow) {
          iframe.contentWindow.postMessage({ type: PING_TYPE, nonce: nonce }, '*');
        }
      }

      function finish(owned) {
        if (settled) return;
        settled = true;
        clearInterval(pingTimer);
        clearTimeout(timeoutTimer);
        window.removeEventListener('message', onMessage);
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
        resolve(owned);
      }

      // Sandboxed without same-origin or top-navigation: the probe cannot read the other site's
      // storage, and that site's scripts cannot navigate this page away.
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('aria-hidden', 'true');
      iframe.setAttribute('tabindex', '-1');
      iframe.style.cssText = 'display:none;width:0;height:0;border:0;';

      window.addEventListener('message', onMessage);
      // Plain homepage URL: no extra query parameters. Launch identifies the probe by its framing.
      iframe.src = origin + '/';
      (document.body || document.documentElement).appendChild(iframe);

      pingTimer = setInterval(ping, PING_INTERVAL_MS);
      timeoutTimer = setTimeout(function () {
        warn('No ownership acknowledgement from', origin);
        finish(false);
      }, OWNERSHIP_TIMEOUT_MS);
    });
  }

  // Resolves true if the origin runs this script. Each origin is probed once per page load.
  function checkOwnership(origin) {
    if (!ownershipPending[origin]) {
      ownershipPending[origin] = probeOrigin(origin)
        .catch(function (err) {
          warn('Ownership check failed for', origin, '-', err && err.message ? err.message : err);
          return false;
        })
        .then(function (owned) {
          ownershipResults[origin] = owned;
          return owned;
        });
    }
    return ownershipPending[origin];
  }

  // Answers pings from the page that framed this copy. Only the acknowledgement is sent; no ECID.
  function listenForPings() {
    window.addEventListener('message', function (event) {
      var data = event.data;
      if (!data || data.type !== PING_TYPE || typeof data.nonce !== 'string') return;
      if (!event.source || event.source !== window.parent) return;
      event.source.postMessage({ type: ACK_TYPE, nonce: data.nonce }, '*');
    });
  }

  function isFramed() {
    try {
      return window.top !== window.self;
    } catch (e) {
      return true;
    }
  }

  // Second-level public suffixes that need three labels to form a registrable domain
  // (e.g. shop.co.uk). Not exhaustive; covers the common cases.
  var MULTI_PART_SUFFIXES = [
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk',
    'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'co.kr',
    'com.br', 'com.mx', 'co.in', 'co.za', 'com.sg', 'com.hk', 'com.cn'
  ];

  function isIPOrLocal(hostname) {
    return hostname.indexOf(':') !== -1 || /^\d+(\.\d+){3}$/.test(hostname) || hostname.indexOf('.') === -1;
  }

  // Reduces a hostname to its registrable domain: www.shop.example.com -> example.com
  function registrableDomain(hostname) {
    var h = String(hostname).toLowerCase().replace(/\.$/, '');

    if (isIPOrLocal(h)) return h;

    var labels = h.split('.');
    var lastTwo = labels.slice(-2).join('.');

    if (MULTI_PART_SUFFIXES.indexOf(lastTwo) !== -1 && labels.length >= 3) {
      return labels.slice(-3).join('.');
    }
    return lastTwo;
  }

  // Ownership is inferred from the page itself: a link is decorated when its host
  // is on the same registrable domain as the current page (e.g. shop.mysite.com from www.mysite.com).
  var pageSite = registrableDomain(window.location.hostname);

  function isSameSite(hostname) {
    return registrableDomain(hostname) === pageSite;
  }

  function onClick(event) {
    if (event.defaultPrevented) return;
    if (event.button !== 0) return;
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;

    var anchor = event.target && event.target.closest && event.target.closest('a[href]');
    if (!anchor) return;

    // Downloads should be left to the browser.
    if (anchor.hasAttribute('download')) return;

    var href = anchor.getAttribute('href');
    if (!href) return;

    var abs;
    try {
      abs = new URL(href, window.location.href);
    } catch (e) {
      return;
    }

    if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return;
    if (abs.hostname === window.location.hostname) return;

    var target = anchor.getAttribute('target');

    // Same registrable domain: owned by definition.
    if (isSameSite(abs.hostname)) {
      event.preventDefault();
      decorateAndGo(abs.href, target);
      return;
    }

    // Another domain: decorate only if its copy of this script answers the ownership handshake.
    var origin = abs.origin;

    if (ownershipResults.hasOwnProperty(origin)) {
      // Already known. Not ours: let the browser handle the click untouched.
      if (!ownershipResults[origin]) return;
      event.preventDefault();
      decorateAndGo(abs.href, target);
      return;
    }

    // First click to this domain: hold the navigation until the handshake finishes.
    event.preventDefault();
    checkOwnership(origin).then(function (owned) {
      if (owned) {
        decorateAndGo(abs.href, target);
      } else {
        navigate(abs.href, target);
      }
    });
  }

  function init() {
    listenForPings();

    // Inside another page (including our own ownership probe), only answer pings.
    if (isFramed()) return;

    document.addEventListener('click', onClick, true);

    waitForAlloy(function () {
      preloadECID();
    });
  }

  try {
    init();
  } catch (err) {
    // Never let this helper break the host page.
    warn('Initialization failed; cross-domain ECID decoration disabled:', err && err.message ? err.message : err);
  }

})();