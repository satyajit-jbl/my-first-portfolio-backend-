import dns from "node:dns";

if (process.env.NODE_ENV !== "production") {
  dns.setServers(["8.8.8.8", "1.1.1.1"]);
}

import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { MongoClient, ObjectId } from "mongodb";
import fetch from "node-fetch"; // for server-side Strava requests

dotenv.config();
const app = express();
app.use(express.json());

// ---- CORS config ----
app.use(
  cors({
    origin: [
      "http://localhost:5173",
      "http://localhost:5174",
      "https://satyajit-ghosh.netlify.app",
      "https://aistudio.google.com/apps/141dc54a-86ff-447d-a45c-2632391b6bef?showAssistant=true&showPreview=true",
      // Add your preview/custom domain here if needed
    ],
    methods: ["GET", "POST", "PUT", "DELETE"],
    credentials: true,
  })
);

// ---- MongoDB setup ----
const MONGODB_URI = process.env.MONGODB_URI;
const DB_NAME = "marathonDB";
const client = new MongoClient(MONGODB_URI);
let eventsCollection;
let visitorsCollection;
let connectPromise = null;

async function connectDB() {
  if (eventsCollection && visitorsCollection) return;
  if (!connectPromise) {
    connectPromise = client
      .connect()
      .then(() => {
        const db = client.db(DB_NAME);
        eventsCollection = db.collection("events");
        visitorsCollection = db.collection("visitors");
        console.log("✅ MongoDB connected");
      })
      .catch((err) => {
        connectPromise = null;
        console.error("❌ MongoDB connection error:", err);
        throw err;
      });
  }
  await connectPromise;
}

// Ensure DB is ready before handling /api routes (safe for Vercel cold starts)
app.use("/api", async (req, res, next) => {
  try {
    await connectDB();
    next();
  } catch {
    res.status(500).json({ error: "Database connection failed" });
  }
});

// ---- Admin middleware ----
function adminAuth(req, res, next) {
  const adminSecret = req.headers["x-admin-secret"];
  if (!adminSecret || adminSecret !== process.env.ADMIN_SECRET) {
    return res.status(403).json({ error: "❌ Unauthorized: Admin password required" });
  }
  next();
}

// ---- Helpers ----
function sortByDateAscending(arr) {
  return arr.sort((a, b) => new Date(a.date) - new Date(b.date));
}

function parseObjectId(id, res) {
  if (!ObjectId.isValid(id)) {
    res.status(400).json({ error: "Invalid event ID" });
    return null;
  }
  return new ObjectId(id);
}

// ----------------- VISITOR COUNTER ROUTES -----------------

// Increment & return total visitor count (call once per browser session)
app.post("/api/visitors/hit", async (req, res) => {
  try {
    const result = await visitorsCollection.findOneAndUpdate(
      { key: "site_total" },
      {
        $inc: { count: 1 },
        $set: { updatedAt: new Date() },
      },
      { upsert: true, returnDocument: "after" }
    );
    // Compatible with both mongodb v4/v5 ({ value }) and v6+ (doc directly)
    const doc = result?.value ?? result;
    res.json({ count: doc?.count ?? 0 });
  } catch (err) {
    console.error("Error updating visitor count:", err);
    res.status(500).json({ error: "Failed to update visitor count" });
  }
});

// Read current visitor count without incrementing
app.get("/api/visitors", async (req, res) => {
  try {
    const doc = await visitorsCollection.findOne({ key: "site_total" });
    res.json({ count: doc?.count ?? 0 });
  } catch (err) {
    console.error("Error fetching visitor count:", err);
    res.status(500).json({ error: "Failed to fetch visitor count" });
  }
});

// ----------------- PUBLIC ROUTES -----------------

// Add Event (Create)
app.post("/api/events", async (req, res) => {
  try {
    const payload = req.body;
    const now = new Date();
    const doc = {
      ...payload,
      isApproved: false,
      pendingAction: "create",
      pendingData: payload,
      createdAt: now,
      updatedAt: now,
      requestedAt: now, // ✅ Save request date
    };
    const result = await eventsCollection.insertOne(doc);
    res.json({
      message: "⚡ Event submitted — pending admin approval",
      id: result.insertedId,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to submit event" });
  }
});

// Get Approved Events
app.get("/api/events", async (req, res) => {
  try {
    const events = await eventsCollection.find({ isApproved: true }).toArray();
    res.json(sortByDateAscending(events));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// Update Event (pending approval)
app.put("/api/events/:id", async (req, res) => {
  const objectId = parseObjectId(req.params.id, res);
  if (!objectId) return;

  try {
    const now = new Date();
    await eventsCollection.updateOne(
      { _id: objectId },
      {
        $set: {
          pendingAction: "update",
          pendingData: req.body,
          updatedAt: now,
          requestedAt: now, // ✅ Save request date
        },
      }
    );
    res.json({ message: "⚡ Update submitted — pending approval" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to submit update" });
  }
});

// Request Delete (pending approval)
app.delete("/api/events/:id/request", async (req, res) => {
  const objectId = parseObjectId(req.params.id, res);
  if (!objectId) return;

  try {
    const now = new Date();
    await eventsCollection.updateOne(
      { _id: objectId },
      {
        $set: {
          pendingAction: "delete",
          updatedAt: now,
          requestedAt: now, // ✅ Save request date
        },
      }
    );
    res.json({ message: "⚡ Deletion requested — pending approval" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to request delete" });
  }
});

// ----------------- ADMIN ROUTES -----------------

// Get Pending Events
app.get("/api/events/pending", adminAuth, async (req, res) => {
  try {
    const pendings = await eventsCollection
      .find({ pendingAction: { $in: ["create", "update", "delete"] } })
      .sort({ requestedAt: 1 })
      .toArray();
    res.json(pendings);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch pending events" });
  }
});

// Approve Pending Event
app.put("/api/events/:id/approve", adminAuth, async (req, res) => {
  const objectId = parseObjectId(req.params.id, res);
  if (!objectId) return;

  try {
    const event = await eventsCollection.findOne({ _id: objectId });
    if (!event) return res.status(404).json({ error: "Not found" });

    const { pendingAction, pendingData } = event;

    if (pendingAction === "create" || pendingAction === "update") {
      const safeData = { ...(pendingData || {}) };
      delete safeData._id;

      await eventsCollection.updateOne(
        { _id: objectId },
        {
          $set: {
            ...safeData,
            isApproved: true,
            pendingAction: null,
            pendingData: null,
            updatedAt: new Date(),
          },
        }
      );
      return res.json({ message: "✅ Action approved" });
    } else if (pendingAction === "delete") {
      await eventsCollection.deleteOne({ _id: objectId });
      return res.json({ message: "🚫 Event deleted" });
    }

    res.status(400).json({ error: "No pending action found" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to approve" });
  }
});

// Reject Pending Event
app.delete("/api/events/:id/reject", adminAuth, async (req, res) => {
  const objectId = parseObjectId(req.params.id, res);
  if (!objectId) return;

  try {
    const event = await eventsCollection.findOne({ _id: objectId });
    if (!event) return res.status(404).json({ error: "Not found" });

    if (event.pendingAction === "create") {
      await eventsCollection.deleteOne({ _id: objectId });
      return res.json({ message: "❌ Create rejected — removed" });
    } else {
      await eventsCollection.updateOne(
        { _id: objectId },
        { $set: { pendingAction: null, pendingData: null, updatedAt: new Date() } }
      );
      return res.json({ message: "❌ Pending request rejected" });
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to reject pending action" });
  }
});

// ----------------- STRAVA API ROUTES -----------------

let STRAVA_ACCESS_TOKEN = process.env.STRAVA_ACCESS_TOKEN;
let STRAVA_REFRESH_TOKEN = process.env.STRAVA_REFRESH_TOKEN;

// ✅ Refresh Strava Access Token
async function refreshStravaToken() {
  try {
    const response = await fetch("https://www.strava.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: process.env.STRAVA_CLIENT_ID,
        client_secret: process.env.STRAVA_CLIENT_SECRET,
        grant_type: "refresh_token",
        refresh_token: STRAVA_REFRESH_TOKEN,
      }),
    });

    const data = await response.json();
    if (data.access_token) {
      STRAVA_ACCESS_TOKEN = data.access_token;
      STRAVA_REFRESH_TOKEN = data.refresh_token;
      console.log("🔄 Strava token refreshed successfully");
    } else {
      console.error("❌ Failed to refresh Strava token:", data);
    }
  } catch (err) {
    console.error("Error refreshing Strava token:", err);
  }
}

// ✅ Fetch Activities
app.get("/api/strava/activities", async (req, res) => {
  try {
    let response = await fetch("https://www.strava.com/api/v3/athlete/activities?per_page=50", {
      headers: { Authorization: `Bearer ${STRAVA_ACCESS_TOKEN}` },
    });

    // If token expired
    if (response.status === 401) {
      await refreshStravaToken();
      response = await fetch("https://www.strava.com/api/v3/athlete/activities?per_page=50", {
        headers: { Authorization: `Bearer ${STRAVA_ACCESS_TOKEN}` },
      });
    }

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Strava API error (${response.status}): ${errorText}`);
    }

    const data = await response.json();
    res.json(data);
  } catch (err) {
    console.error("Error fetching Strava activities:", err);
    res.status(500).json({ error: "Failed to fetch Strava activities" });
  }
});

// Health check
app.get("/", (req, res) => res.send("🎯 Marathon API is running..."));

// Local dev
if (process.env.NODE_ENV !== "production") {
  const PORT = process.env.PORT || 5000;
  app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
}

export default app;