const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp, getApps } = require("firebase-admin/app");
const { FieldValue, getFirestore } = require("firebase-admin/firestore");

function getDb() {
  const app = getApps()[0] || initializeApp();
  return getFirestore(app);
}

const ALLOWED = ["a", "b", "c", "d"];
const MAX_TOTAL = 9999999;
const IP_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const GLOBAL_MAX_PER_MINUTE = 30;
const POLL_PATH = ["polls", "main"];

function clientIp(request) {
  const forwarded = request.rawRequest && request.rawRequest.headers
    ? request.rawRequest.headers["x-forwarded-for"]
    : "";
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return (request.rawRequest && request.rawRequest.ip) || "unknown";
}

function ipDocId(ip) {
  return encodeURIComponent(ip).slice(0, 700);
}

function optionSum(options) {
  return ALLOWED.reduce(function (total, key) {
    const n = Number(options[key] || 0);
    return total + (Number.isFinite(n) ? n : 0);
  }, 0);
}

function optionsCorrupt(options) {
  return ALLOWED.some(function (key) {
    const n = Number(options[key] || 0);
    return !Number.isFinite(n) || n < 0 || n > MAX_TOTAL;
  });
}

exports.vote = onCall(
  {
    maxInstances: 10,
    enforceAppCheck: true,
  },
  async (request) => {
    const choice = request.data && request.data.choice;
    if (ALLOWED.indexOf(choice) === -1) {
      throw new HttpsError("invalid-argument", "Invalid choice.");
    }

    const db = getDb();
    const pollRef = db.doc(POLL_PATH.join("/"));
    const now = Date.now();
    const ip = clientIp(request);
    const ipRef = db.doc("rateLimits/" + ipDocId(ip));
    const globalRef = db.doc("rateLimits/global");

    let fail = null;
    await db.runTransaction(async (tx) => {
      fail = null;
      const pollSnap = await tx.get(pollRef);
      const poll = pollSnap.exists ? pollSnap.data() || {} : null;
      if (poll && poll.accepting === false) {
        fail = "failed-precondition";
        return;
      }

      const options = poll && poll.options ? poll.options : { a: 0, b: 0, c: 0, d: 0 };
      if (poll && (optionsCorrupt(options) || optionSum(options) >= MAX_TOTAL)) {
        tx.update(pollRef, { accepting: false });
        fail = "failed-precondition";
        return;
      }

      const ipSnap = await tx.get(ipRef);
      const lastVoteAt = ipSnap.exists ? Number(ipSnap.data().lastVoteAt || 0) : 0;
      if (lastVoteAt && now - lastVoteAt < IP_COOLDOWN_MS) {
        fail = "resource-exhausted";
        return;
      }

      const globalSnap = await tx.get(globalRef);
      const global = globalSnap.exists ? globalSnap.data() : {};
      const windowStart = Number(global.windowStart || 0);
      const windowCount = Number(global.count || 0);
      const sameWindow = windowStart && now - windowStart < 60 * 1000;
      const nextCount = sameWindow ? windowCount + 1 : 1;
      const nextWindowStart = sameWindow ? windowStart : now;
      if (nextCount > GLOBAL_MAX_PER_MINUTE) {
        fail = "resource-exhausted";
        return;
      }

      if (!pollSnap.exists) {
        const seeded = { a: 0, b: 0, c: 0, d: 0 };
        seeded[choice] = 1;
        tx.set(pollRef, {
          question: "How many independent intellects actually participated in this conversation?",
          options: seeded,
          labels: {
            a: "A human working collaboratively with AI.",
            b: "A human working entirely alone.",
            c: "An AI operating entirely alone.",
            d: "I have another opinion. (Feel free to contact me.)"
          },
          accepting: true
        });
      } else {
        const patch = {
          accepting: true
        };
        patch["options." + choice] = FieldValue.increment(1);
        if (optionSum(options) + 1 >= MAX_TOTAL) {
          patch.accepting = false;
        }
        tx.update(pollRef, patch);
      }

      tx.set(ipRef, { lastVoteAt: now }, { merge: true });
      tx.set(
        globalRef,
        { windowStart: nextWindowStart, count: nextCount },
        { merge: true }
      );
    });

    if (fail) {
      throw new HttpsError(fail, "Unavailable.");
    }

    return { ok: true };
  }
);
