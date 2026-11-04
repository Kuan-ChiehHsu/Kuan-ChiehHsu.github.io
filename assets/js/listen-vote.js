(function () {
  var MAX_TOTAL = 9999999;
  var TRIPWIRE = 10000000;
  var MAX_JUMP = 20;
  var CHOICES = ["a", "b", "c", "d"];
  var FIREBASE_SDK = "https://www.gstatic.com/firebasejs/10.14.1";

  function $(id) {
    return document.getElementById(id);
  }

  function formatTime(seconds) {
    if (!isFinite(seconds) || seconds < 0) return "0:00";
    var m = Math.floor(seconds / 60);
    var s = Math.floor(seconds % 60);
    return m + ":" + (s < 10 ? "0" : "") + s;
  }

  function isConfigured(cfg) {
    return !!(
      cfg &&
      cfg.firebase &&
      cfg.firebase.apiKey &&
      cfg.firebase.projectId &&
      cfg.recaptchaSiteKey
    );
  }

  function readOptions(data) {
    var src = (data && data.options) || {};
    var out = {};
    CHOICES.forEach(function (key) {
      var n = Number(src[key]);
      out[key] = isFinite(n) ? n : 0;
    });
    return out;
  }

  function sumOptions(options) {
    return CHOICES.reduce(function (total, key) {
      return total + options[key];
    }, 0);
  }

  function isCorrupt(options) {
    var total = sumOptions(options);
    if (total > TRIPWIRE) return true;
    return CHOICES.some(function (key) {
      return options[key] < 0 || options[key] > TRIPWIRE;
    });
  }

  function jumpedTooFar(previous, next) {
    if (!previous) return false;
    return CHOICES.some(function (key) {
      return next[key] - previous[key] > MAX_JUMP;
    });
  }

  function initListenVote() {
    var root = $("listen-vote");
    if (!root || root.getAttribute("data-bound") === "1") return;
    root.setAttribute("data-bound", "1");

    var audio = $("listen-vote-audio");
    var playBtn = $("listen-vote-play");
    var meter = $("listen-vote-meter");
    var timeEl = $("listen-vote-time");
    var hint = $("listen-vote-hint");
    var poll = $("listen-vote-poll");
    var form = $("listen-vote-form");
    var formStatus = $("listen-vote-form-status");
    var results = $("listen-vote-results");
    var bars = $("listen-vote-bars");
    var status = $("listen-vote-status");
    var submitBtn = $("listen-vote-submit");
    var storageKey = root.getAttribute("data-storage-key") || "listen-vote-v1";
    var cfg = window.LISTEN_VOTE_CONFIG || {};
    var labels = cfg.labels || {};
    var lastGood = null;
    var frozen = false;
    var firebaseApi = null;
    var unsub = null;

    function setHint(text) {
      if (hint) hint.textContent = text;
    }

    function setFormStatus(text) {
      if (!formStatus) return;
      if (!text) {
        formStatus.hidden = true;
        formStatus.textContent = "";
        return;
      }
      formStatus.hidden = false;
      formStatus.textContent = text;
    }

    function renderBars(options) {
      var total = Math.max(sumOptions(options), 1);
      bars.innerHTML = "";
      CHOICES.forEach(function (key) {
        var count = options[key];
        var pct = Math.max(0, Math.min(100, (count / total) * 100));
        var li = document.createElement("li");
        li.className = "listen-vote__bar-row";
        li.innerHTML =
          '<div class="listen-vote__bar-label"><span></span><span></span></div>' +
          '<div class="listen-vote__bar-track"><span class="listen-vote__bar-fill"></span></div>';
        li.querySelector(".listen-vote__bar-label span:first-child").textContent =
          labels[key] || key;
        li.querySelector(".listen-vote__bar-label span:last-child").textContent =
          count + " (" + Math.round(pct) + "%)";
        li.querySelector(".listen-vote__bar-fill").style.width = pct + "%";
        bars.appendChild(li);
      });
    }

    function applySnapshot(options) {
      if (frozen) return;
      if (isCorrupt(options) || jumpedTooFar(lastGood, options)) {
        frozen = true;
        if (lastGood) renderBars(lastGood);
        status.textContent = "Results frozen.";
        return;
      }
      lastGood = options;
      renderBars(options);
      if (sumOptions(options) >= MAX_TOTAL) {
        frozen = true;
        status.textContent = "Voting is closed.";
      } else {
        status.textContent = "";
      }
    }

    function showResults() {
      poll.hidden = true;
      hint.hidden = true;
      results.hidden = false;
    }

    function showPoll() {
      poll.hidden = false;
      setHint("Choose an option, then vote.");
    }

    async function loadFirebase() {
      if (firebaseApi) return firebaseApi;
      if (!isConfigured(cfg)) {
        throw new Error("not-configured");
      }

      var appMod = await import(FIREBASE_SDK + "/firebase-app.js");
      var fsMod = await import(FIREBASE_SDK + "/firebase-firestore.js");
      var fnMod = await import(FIREBASE_SDK + "/firebase-functions.js");
      var app = appMod.initializeApp(cfg.firebase);

      if (cfg.recaptchaSiteKey) {
        if (location.hostname === "localhost" || location.hostname === "127.0.0.1") {
          self.FIREBASE_APPCHECK_DEBUG_TOKEN = true;
        }
        var checkMod = await import(FIREBASE_SDK + "/firebase-app-check.js");
        checkMod.initializeAppCheck(app, {
          provider: new checkMod.ReCaptchaEnterpriseProvider(cfg.recaptchaSiteKey),
          isTokenAutoRefreshEnabled: true
        });
      }

      firebaseApi = {
        db: fsMod.getFirestore(app),
        doc: fsMod.doc,
        onSnapshot: fsMod.onSnapshot,
        functions: fnMod.getFunctions(app),
        httpsCallable: fnMod.httpsCallable
      };
      return firebaseApi;
    }

    async function startLiveResults() {
      showResults();
      try {
        var api = await loadFirebase();
        if (unsub) return;
        var ref = api.doc(api.db, cfg.pollPath || "polls/main");
        unsub = api.onSnapshot(ref, function (snap) {
          if (!snap.exists()) {
            status.textContent = "Poll is unavailable.";
            return;
          }
          applySnapshot(readOptions(snap.data()));
        }, function () {
          status.textContent = "Could not load live results.";
        });
      } catch (err) {
        if (err && err.message === "not-configured") {
          status.textContent = "Poll backend is not connected yet.";
          renderBars({ a: 0, b: 0, c: 0 });
          return;
        }
        status.textContent = "Could not load live results.";
      }
    }

    function updateMeter() {
      var duration = audio.duration;
      var current = audio.currentTime || 0;
      timeEl.textContent = formatTime(current);
      if (!isFinite(duration) || duration <= 0) {
        meter.style.width = "0%";
        return;
      }
      meter.style.width = Math.min(100, (current / duration) * 100) + "%";
    }

    playBtn.addEventListener("click", function () {
      if (audio.paused) {
        var playPromise = audio.play();
        if (playPromise && typeof playPromise.catch === "function") {
          playPromise.catch(function () {});
        }
      } else {
        audio.pause();
      }
    });

    audio.addEventListener("play", function () {
      playBtn.textContent = "Pause";
    });

    audio.addEventListener("pause", function () {
      playBtn.textContent = audio.ended ? "Play clip" : "Play clip";
    });

    audio.addEventListener("timeupdate", updateMeter);
    audio.addEventListener("loadedmetadata", updateMeter);

    audio.addEventListener("ended", function () {
      var duration = audio.duration;
      var current = audio.currentTime || 0;
      var finished =
        isFinite(duration) && duration > 1
          ? current >= duration - 0.75 || current / duration >= 0.95
          : current >= 40;
      if (!finished) return;
      playBtn.textContent = "Play clip";
      meter.style.width = "100%";
      if (localStorage.getItem(storageKey) === "1") return;
      showPoll();
    });

    form.addEventListener("submit", async function (event) {
      event.preventDefault();
      var choice = (form.querySelector('input[name="listen-vote-choice"]:checked') || {}).value;
      if (CHOICES.indexOf(choice) === -1) return;

      submitBtn.disabled = true;
      setFormStatus("Submitting…");

      try {
        var api = await loadFirebase();
        var vote = api.httpsCallable(api.functions, cfg.voteFunction || "vote");
        await vote({ choice: choice });
        localStorage.setItem(storageKey, "1");
        setFormStatus("");
        await startLiveResults();
      } catch (err) {
        submitBtn.disabled = false;
        console.error("listen-vote", err);
        if (err && err.message === "not-configured") {
          setFormStatus("Poll backend is not connected yet. Fill in listen-vote-config.js after creating the Firebase project.");
          return;
        }
        var code = String((err && err.code) || "");
        if (code.indexOf("unauthenticated") !== -1) {
          setFormStatus(
            "Vote blocked by App Check. On localhost, copy the App Check debug token from the console and add it in Firebase → App Check → Manage debug tokens."
          );
          return;
        }
        setFormStatus("Vote could not be recorded. Please try again later.");
      }
    });

    if (localStorage.getItem(storageKey) === "1") {
      setHint("");
      startLiveResults();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initListenVote);
  } else {
    initListenVote();
  }
})();
