const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const fs = require('fs');
const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const cors = require('cors');
const mongoose = require('mongoose');

const app = express();
app.use(cors());
app.use(express.json());

// ── Code execution proxy ──
const WANDBOX_COMPILERS = {
  python: 'cpython-3.10.22',
  javascript: 'nodejs-20.17.0',
  java: 'openjdk-jdk-21+35',
  cpp: 'gcc-13.2.0',
  c: 'gcc-13.2.0-c'
};

const JUDGE0_IDS = {
  python: 71,
  javascript: 63,
  java: 62,
  cpp: 54,
  c: 50
};

async function runOnWandbox(language, sourceCode, stdin) {
  const compiler = WANDBOX_COMPILERS[language];
  if (!compiler) throw new Error('Unsupported language');

  const code = language === 'java'
    ? sourceCode.replace(/\bpublic\s+(class|interface|enum)\b/g, '$1')
    : sourceCode;

  const resp = await fetch('https://wandbox.org/api/compile.json', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, compiler, stdin: stdin || '' })
  });
  if (!resp.ok) throw new Error(`Wandbox HTTP ${resp.status}`);

  const data = await resp.json();
  if (data.error) throw new Error(data.error);

  const compileError = data.compiler_error || '';
  const exitCode = String(data.status) === '0' && !compileError ? 0 : 1;
  return {
    stdout: data.program_output || '',
    stderr: compileError || data.program_error || '',
    exitCode,
    status: exitCode === 0 ? 'Success' : 'Error',
    language
  };
}

async function runOnJudge0(language, sourceCode, stdin) {
  const languageId = JUDGE0_IDS[language];
  if (!languageId) throw new Error('Unsupported language');

  const resp = await fetch('https://ce.judge0.com/submissions?base64_encoded=false&wait=true', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source_code: sourceCode, language_id: languageId, stdin: stdin || '' })
  });
  if (!resp.ok) throw new Error(`Judge0 HTTP ${resp.status}`);

  const data = await resp.json();
  const isError = data.status?.id > 3 || !!data.compile_output;
  return {
    stdout: data.stdout || '',
    stderr: data.compile_output || data.stderr || data.message || '',
    exitCode: isError ? 1 : 0,
    status: data.status?.description || (isError ? 'Error' : 'Success'),
    language
  };
}

app.post('/api/run-code', async (req, res) => {
  const { language, code, stdin } = req.body || {};
  if (!language || typeof code !== 'string') {
    return res.status(400).json({ error: 'language and code are required' });
  }

  try {
    try {
      return res.json(await runOnWandbox(language, code, stdin));
    } catch (primaryErr) {
      console.warn('Wandbox failed, trying Judge0:', primaryErr.message);
      return res.json(await runOnJudge0(language, code, stdin));
    }
  } catch (err) {
    console.error('Code execution failed:', err.message);
    return res.status(502).json({ error: `Code execution service unavailable: ${err.message}` });
  }
});

// Cloudflare TURN credential generator
async function getCloudflareICEServers() {
    return new Promise((resolve, reject) => {
        const body = JSON.stringify({ ttl: 86400 }); // 24-hour credentials
        const options = {
            hostname: 'rtc.live.cloudflare.com',
            path: `/v1/turn/keys/${process.env.CF_TURN_TOKEN_ID}/credentials/generate`,
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${process.env.CF_TURN_API_TOKEN}`,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(body)
            }
        };
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try { resolve(JSON.parse(data)); }
                catch (e) { reject(e); }
            });
        });
        req.on('error', reject);
        req.write(body);
        req.end();
    });
}

const STUN_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
];

// REST endpoint — client fetches fresh TURN credentials before each call
app.get('/api/ice-servers', async (req, res) => {
    if (!process.env.CF_TURN_TOKEN_ID || !process.env.CF_TURN_API_TOKEN) {
        console.warn('Cloudflare TURN not configured — using public STUN servers.');
        return res.json(STUN_SERVERS);
    }

    try {
        const data = await getCloudflareICEServers();
        // data.iceServers contains urls, username, credential
        const iceServers = Array.isArray(data) ? data : data.iceServers;
        if (!Array.isArray(iceServers) || iceServers.length === 0) {
            throw new Error(data.error || 'Cloudflare TURN returned no ICE servers');
        }
        res.json(iceServers);
    } catch (err) {
        console.error('Cloudflare TURN error:', err.message);
        // Fallback to Google STUN if Cloudflare fails
        res.json(STUN_SERVERS);
    }
});

// Lightweight health check (useful for uptime monitors to avoid Render cold starts)
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        storage: dbReady() ? 'mongodb' : 'local',
        uptime: Math.round(process.uptime())
    });
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  pingTimeout: 180000, // Increased to 3 minutes for distant/weak connections
  pingInterval: 25000,
  connectTimeout: 45000,
  transports: ['websocket', 'polling'] // Allow fallback
});

const REQUIRED_ENV = {
  MongoDB: ['MONGODB_URI'],
  Gemini: ['GEMINI_API_KEY'],
  'Cloudflare TURN': ['CF_TURN_TOKEN_ID', 'CF_TURN_API_TOKEN']
};

function logEnvConfiguration() {
  console.log('Environment configuration:');
  for (const [service, keys] of Object.entries(REQUIRED_ENV)) {
    const missing = keys.filter(key => !process.env[key]);
    console.log(
      missing.length
        ? `  ${service}: NOT configured (missing ${missing.join(', ')})`
        : `  ${service}: configured`
    );
  }
}

logEnvConfiguration();

// MongoDB Connection
const MONGODB_URI = process.env.MONGODB_URI;
if (MONGODB_URI) {
  mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 8000 })
    .then(() => console.log(' MongoDB Connected Successfully'))
    .catch(err => console.log(' DB Connection Error:', err));
} else {
  console.log('ℹ️  No MONGODB_URI found. Using local file persistence (server/.data).');
}

// Room Schema for DB Persistence
const roomSchema = new mongoose.Schema({
  id: String,
  name: String,
  description: String,
  tag: String,
  roomKey: String, // Dynamic key for joining rooms
  participants: [{
    socketId: String,
    username: String,
    peerId: String
  }],
  createdAt: { type: Date, default: Date.now }
});

const RoomModel = mongoose.model('Room', roomSchema);

// Message Schema for Chat Persistence
const messageSchema = new mongoose.Schema({
  roomId: String,
  username: String,
  message: String,
  time: String,
  createdAt: { type: Date, default: Date.now }
});

const MessageModel = mongoose.model('Message', messageSchema);

// User Schema for Persistence
const userSchema = new mongoose.Schema({
  name: { type: String },
  email: { type: String, index: true },
  avatar: String,
  joinedAt: { type: Date, default: Date.now }
});

const UserModel = mongoose.model('User', userSchema);

// Resource Schema for File Sharing
const resourceSchema = new mongoose.Schema({
  roomId: String,
  sender: String,
  fileName: String,
  fileType: String,
  fileData: String, // Base64 string
  createdAt: { type: Date, default: Date.now }
});

const ResourceModel = mongoose.model('Resource', resourceSchema);

// ── Storage layer: MongoDB when available, in-memory fallback otherwise ──
const DEFAULT_ROOMS = [
  { id: 'maths', name: 'Mathematics & Calculus', description: 'Advanced calculus and linear algebra collaboration group.', tag: 'Academic' },
  { id: 'social', name: 'Social Studies & History', description: 'Discussing world history and modern social structures.', tag: 'Theories' },
  { id: 'design', name: 'UI/UX Design Studio', description: 'Creative workspace for designers and front-end devs.', tag: 'Creative' },
  { id: 'coding', name: 'Competitive Coding', description: 'Algorithms, data structures and LeetCode problems.', tag: 'Technical' }
];

const memoryRooms = new Map(DEFAULT_ROOMS.map(r => [r.id, { ...r, createdAt: new Date().toISOString() }]));
const memoryMessages = new Map(); // roomId -> array of messages
const memoryResources = new Map(); // roomId -> array of resources
const offlineUsers = new Map(); // email -> user

const DATA_DIR = path.join(__dirname, '.data');
const DATA_FILE = path.join(DATA_DIR, 'store.json');

function loadStore() {
  if (process.env.MONGODB_URI) return;
  try {
    const saved = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (saved.users) Object.entries(saved.users).forEach(([email, user]) => offlineUsers.set(email, user));
    if (saved.rooms) Object.entries(saved.rooms).forEach(([id, room]) => memoryRooms.set(id, room));
    if (saved.messages) Object.entries(saved.messages).forEach(([id, list]) => memoryMessages.set(id, list));
    if (saved.resources) Object.entries(saved.resources).forEach(([id, list]) => memoryResources.set(id, list));
    console.log(`💾 Loaded ${offlineUsers.size} saved account(s) from local storage.`);
  } catch {
    // no saved data yet
  }
}

function saveStore() {
  if (process.env.MONGODB_URI) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify({
      users: Object.fromEntries(offlineUsers),
      rooms: Object.fromEntries(memoryRooms),
      messages: Object.fromEntries(memoryMessages),
      resources: Object.fromEntries(memoryResources)
    }, null, 2));
  } catch (e) {
    console.log('⚠️ Could not save local data:', e.message);
  }
}

loadStore();

function dbReady() {
  return mongoose.connection.readyState === 1;
}

function newId() {
  return new mongoose.Types.ObjectId().toString();
}

async function listRooms() {
  if (dbReady()) {
    try {
      const rooms = await RoomModel.find({}).lean();
      if (rooms.length > 0) {
        rooms.forEach(r => memoryRooms.set(r.id, r));
        return rooms;
      }
    } catch (e) {
      console.log('⚠️ MongoDB rooms read failed, using memory:', e.message);
    }
  }
  return Array.from(memoryRooms.values());
}

async function findRoom(roomId) {
  if (dbReady()) {
    try {
      const room = await RoomModel.findOne({ id: roomId }).lean();
      if (room) return room;
    } catch (e) {
      console.log('⚠️ MongoDB room lookup failed, using memory:', e.message);
    }
  }
  return memoryRooms.get(roomId) || null;
}

async function createRoomRecord(roomData) {
  const existing = await findRoom(roomData.id);
  if (existing) return { exists: true };

  const room = { ...roomData, createdAt: new Date().toISOString() };
  memoryRooms.set(room.id, room);

  if (dbReady()) {
    try {
      await RoomModel.create(room);
    } catch (e) {
      console.log('⚠️ MongoDB room write failed, kept in memory:', e.message);
    }
  }
  saveStore();
  return { room };
}

async function deleteRoomRecord(roomId) {
  memoryRooms.delete(roomId);
  memoryMessages.delete(roomId);
  memoryResources.delete(roomId);
  saveStore();

  if (dbReady()) {
    try {
      await Promise.all([
        RoomModel.deleteOne({ id: roomId }),
        MessageModel.deleteMany({ roomId }),
        ResourceModel.deleteMany({ roomId })
      ]);
    } catch (e) {
      console.log('⚠️ MongoDB room delete failed:', e.message);
    }
  }
}

async function listMessages(roomId, limit = 100) {
  if (dbReady()) {
    try {
      const messages = await MessageModel.find({ roomId }).sort({ createdAt: 1 }).limit(limit).lean();
      if (messages.length > 0) return messages;
    } catch (e) {
      console.log('⚠️ MongoDB message read failed, using memory:', e.message);
    }
  }
  return (memoryMessages.get(roomId) || []).slice(-limit);
}

async function listRecentMessages(roomId, limit = 20) {
  if (dbReady()) {
    try {
      const messages = await MessageModel.find({ roomId }).sort({ createdAt: -1 }).limit(limit).lean();
      if (messages.length > 0) return messages;
    } catch (e) {
      console.log('⚠️ MongoDB message read failed, using memory:', e.message);
    }
  }
  return (memoryMessages.get(roomId) || []).slice(-limit).reverse();
}

async function addMessage({ roomId, username, message, time }) {
  const record = {
    _id: newId(),
    roomId,
    username,
    message,
    time,
    createdAt: new Date().toISOString()
  };

  if (!memoryMessages.has(roomId)) memoryMessages.set(roomId, []);
  memoryMessages.get(roomId).push(record);
  saveStore();

  if (dbReady()) {
    try {
      await MessageModel.create({ roomId, username, message, time });
    } catch (e) {
      console.log('⚠️ MongoDB message write failed, kept in memory:', e.message);
    }
  }
  return record;
}

async function listResources(roomId, limit = 50) {
  if (dbReady()) {
    try {
      const files = await ResourceModel.find({ roomId }).sort({ createdAt: -1 }).limit(limit).lean();
      if (files.length > 0) return files;
    } catch (e) {
      console.log('⚠️ MongoDB resource read failed, using memory:', e.message);
    }
  }
  return (memoryResources.get(roomId) || []).slice(-limit).reverse();
}

async function addResource(fileData) {
  const record = {
    _id: newId(),
    ...fileData,
    createdAt: new Date().toISOString()
  };

  if (!memoryResources.has(fileData.roomId)) memoryResources.set(fileData.roomId, []);
  memoryResources.get(fileData.roomId).push(record);
  saveStore();

  if (dbReady()) {
    try {
      await ResourceModel.create(fileData);
    } catch (e) {
      console.log('⚠️ MongoDB resource write failed, kept in memory:', e.message);
    }
  }
  return record;
}

async function findUserByEmail(email) {
  if (dbReady()) {
    try {
      const user = await UserModel.findOne({ email }).lean();
      if (user) {
        const normalized = { ...user, _id: String(user._id) };
        offlineUsers.set(email, normalized);
        return normalized;
      }
    } catch (e) {
      console.log('⚠️ MongoDB user lookup failed, using memory:', e.message);
    }
  }
  return offlineUsers.get(email) || null;
}

async function createUserRecord(email, name) {
  const existing = await findUserByEmail(email);
  if (existing) return { exists: true };

  const displayName = (name || email.split('@')[0] || 'Student').trim() || 'Student';
  const user = {
    _id: newId(),
    name: displayName,
    email,
    avatar: displayName.charAt(0).toUpperCase(),
    joinedAt: new Date().toISOString()
  };
  offlineUsers.set(email, user);

  if (dbReady()) {
    try {
      const created = await UserModel.create({ name: displayName, email, avatar: user.avatar });
      user._id = String(created._id);
      offlineUsers.set(email, user);
    } catch (e) {
      console.log('⚠️ MongoDB user write failed, kept in memory:', e.message);
    }
  }
  saveStore();
  return { user };
}

async function updateUserRecord(email, userId, newName) {
  const displayName = (newName || '').trim();
  const cached = email ? offlineUsers.get(email) : null;

  if (displayName && cached) {
    cached.name = displayName;
    cached.avatar = displayName.charAt(0).toUpperCase();
    saveStore();
  }

  if (dbReady() && userId) {
    try {
      const updated = await UserModel.findByIdAndUpdate(
        userId,
        { name: displayName },
        { new: true }
      ).lean();
      if (updated) {
        const normalized = { ...updated, _id: String(updated._id) };
        if (email) offlineUsers.set(email, normalized);
        saveStore();
        return normalized;
      }
    } catch (e) {
      console.log('⚠️ MongoDB user update failed, using memory:', e.message);
    }
  }
  return cached;
}

async function getStats() {
  let users = offlineUsers.size;
  let rooms = memoryRooms.size;
  let messages = Array.from(memoryMessages.values()).reduce((acc, list) => acc + list.length, 0);

  if (dbReady()) {
    try {
      users = Math.max(users, await UserModel.countDocuments());
      rooms = Math.max(rooms, await RoomModel.countDocuments());
      messages = Math.max(messages, await MessageModel.countDocuments());
    } catch (e) {
      console.log('⚠️ MongoDB stats failed, using memory:', e.message);
    }
  }

  return {
    users,
    rooms,
    messages,
    activeNow: Array.from(activeParticipants.values()).reduce((acc, set) => acc + set.size, 0)
  };
}

// Seed Initial Rooms if DB is empty
async function seedRooms() {
  if (!process.env.MONGODB_URI) {
    console.log('ℹ️  No MONGODB_URI — using in-memory rooms, users, chat and resources.');
    return;
  }
  try {
    const count = await RoomModel.countDocuments();

    // GLOBAL CLEANUP: Every time the server starts, we wipe the chat and resources
    // This ensures the "Virtual Room" doesn't have 4-day old messages from dead sessions.
    console.log('🧹 Performing Global Session Cleanup...');
    await Promise.all([
      MessageModel.deleteMany({}),
      ResourceModel.deleteMany({})
    ]);
    console.log('✅ Chat and Resources reset for fresh session.');

    if (count === 0) {
      await RoomModel.insertMany(DEFAULT_ROOMS);
      console.log('Default rooms seeded in MongoDB');
    }
  } catch (dbErr) {
    console.log('⚠️ Database initialization failed. Continuing falling back to in-memory state.', dbErr.message);
  }
}
seedRooms();

// In-Memory Fallback for active state (or you could use the DB directly)
// Handling active participants in-memory is usually faster for WebRTC signaling
const activeParticipants = new Map(); // roomId -> Set of participant objects

async function getRoomInfo(roomId) {
  const room = await findRoom(roomId);
  const active = activeParticipants.get(roomId) || new Set();
  return {
    participants: Array.from(active),
    count: active.size,
    dbInfo: room
  };
}

async function broadcastRoomUpdate(roomId) {
  const active = activeParticipants.get(roomId) || new Set();
  const participantList = Array.from(active);
  const count = participantList.length;

  // Send to people IN the room (Immediate memory-based update)
  io.to(roomId).emit('room_update', {
    participants: participantList,
    count: count
  });

  // Update lobby counts
  io.to(`lobby_${roomId}`).emit('room_count', {
    roomId,
    count: count
  });

  // CLEANUP LOGIC: If room is empty, wipe the stored messages and resources
  if (count === 0) {
    console.log(`🧹 Room [${roomId}] is empty. Cleaning up resources and chat...`);
    memoryMessages.delete(roomId);
    memoryResources.delete(roomId);
    saveStore();
    try {
      if (dbReady()) {
        await Promise.all([
          MessageModel.deleteMany({ roomId }),
          ResourceModel.deleteMany({ roomId })
        ]);
      }
      console.log(`✅ Cleanup complete for room [${roomId}]`);
    } catch (err) {
      console.error(`❌ Cleanup failed for room [${roomId}]:`, err);
    }
  }

  console.log(`Room [${roomId}]: ${count} active`);
}

// Single-Session Enforcement: email -> socketId
const activeUserSessions = new Map();

io.on('connection', (socket) => {
  console.log(` Socket connected: ${socket.id}`);

  // User wants to preview room count
  socket.on('preview_room', async (roomId) => {
    socket.join(`lobby_${roomId}`);
    const info = await getRoomInfo(roomId);
    socket.emit('room_count', { roomId, count: info.count });
  });

  // User Auth / Persistence
  socket.on('register_user', async (userData) => {
    try {
      const mode = userData.mode || 'login';
      if (!userData.email) {
        return socket.emit('auth_error', 'Email is required for authentication.');
      }

      // iOS/iPad AutoFill often adds spaces or capitalizes emails, breaking MongoDB lookups
      const sanitizedEmail = userData.email.trim().toLowerCase();

      // ── Single-Session Enforcement ──
      const existingSocketId = activeUserSessions.get(sanitizedEmail);
      if (existingSocketId && existingSocketId !== socket.id) {
        // Kick old session immediately
        const oldSocket = io.sockets.sockets.get(existingSocketId);
        if (oldSocket) {
          oldSocket.emit('force_logout', '⚠️ Your account was signed in on another device. You have been logged out.');
          oldSocket.disconnect(true);
        }
        console.log(`🔄 Session replaced for ${sanitizedEmail} — old socket ${existingSocketId} kicked.`);
      }
      // Register new session
      activeUserSessions.set(sanitizedEmail, socket.id);
      socket.data.email = sanitizedEmail; // Save for disconnect cleanup

      if (mode === 'login') {
        let user = await findUserByEmail(sanitizedEmail);
        // When running without MongoDB, allow restoring a saved session from the
        // client (which sends the stored name) even after a server restart.
        if (!user && !dbReady() && userData.name) {
          const restored = await createUserRecord(sanitizedEmail, userData.name);
          user = restored.user;
        }
        if (!user) {
          return socket.emit('auth_error', 'Account not found. Please register first.');
        }
        console.log(`🔐 User logged in: ${user.name}`);
        return socket.emit('user_registered', user);
      }

      if (mode === 'register') {
        const nameToUse = userData.name || sanitizedEmail.split('@')[0];
        const result = await createUserRecord(sanitizedEmail, nameToUse);
        if (result.exists) {
          return socket.emit('auth_error', 'Account already exists. Please login instead.');
        }
        console.log(`👤 New user registered: ${result.user.name}`);
        return socket.emit('user_registered', result.user);
      }

    } catch (err) {
      console.log('❌ Error registering user:', err);
      socket.emit('auth_error', 'Authentication failed on server.');
    }
  });

  // Fetch Platform Stats
  socket.on('get_stats', async () => {
    try {
      socket.emit('stats_data', await getStats());
    } catch (err) {
      console.log(' Error fetching stats:', err);
    }
  });

  // Fetch all rooms
  socket.on('get_rooms', async () => {
    try {
      const rooms = await listRooms();
      socket.emit('rooms_list', rooms);
    } catch (err) {
      console.log('❌ Error fetching rooms:', err);
      socket.emit('rooms_list', []);
    }
  });

  // User joins a room
  socket.on('join_room', async ({ roomId, username, peerId, isVideoOn, isMicOn, roomKey }) => {
    console.log(` ${username} attempting to join room [${roomId}]`);

    // Server-side Security Check for Room Key
    const roomInDb = await findRoom(roomId);
    if (roomInDb && roomInDb.roomKey && roomInDb.roomKey !== roomKey) {
      console.log(`Blocked join for ${username}: Incorrect Key`);
      return socket.emit('join_error', 'Invalid Room Key. Access Denied.');
    }

    socket.leave(`lobby_${roomId}`);
    socket.join(roomId);
    socket.peerId = peerId;
    socket.username = username;

    // Fetch message history
    const history = await listMessages(roomId);
    socket.emit('message_history', history);

    // Add to active memory
    if (!activeParticipants.has(roomId)) {
      activeParticipants.set(roomId, new Set());
    }

    const participants = activeParticipants.get(roomId);

    // Remove stale data
    const filtered = Array.from(participants).filter(p =>
      p.socketId !== socket.id &&
      p.peerId !== peerId
    );

    const newParticipant = {
      socketId: socket.id,
      username,
      peerId,
      isVideoOn: isVideoOn !== undefined ? isVideoOn : true,
      isMicOn: isMicOn !== undefined ? isMicOn : true
    };

    activeParticipants.set(roomId, new Set([...filtered, newParticipant]));

    // Signaling
    socket.emit('existing_participants', filtered);
    socket.to(roomId).emit('new_participant', newParticipant);

    broadcastRoomUpdate(roomId);
  });

  socket.on('leave_room', (roomId) => {
    if (activeParticipants.has(roomId)) {
      const participants = activeParticipants.get(roomId);
      const pArray = Array.from(participants);
      const person = pArray.find(p => p.socketId === socket.id);

      if (person) {
        const filtered = pArray.filter(p => p.socketId !== socket.id);
        if (filtered.length === 0) {
          activeParticipants.delete(roomId);
        } else {
          activeParticipants.set(roomId, new Set(filtered));
        }
        socket.to(roomId).emit('participant_left', person.peerId);
        broadcastRoomUpdate(roomId);
      }
    }
    socket.leave(roomId);
  });

  socket.on('send_message', async ({ roomId, message, username }) => {
    const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    try {
      const saved = await addMessage({ roomId, username, message, time });

      io.in(roomId).emit('receive_message', {
        id: saved._id,
        username,
        message,
        time,
        createdAt: saved.createdAt
      });
    } catch (err) {
      console.log('❌ Error sending message:', err.message);
      io.in(roomId).emit('receive_message', {
        id: Date.now().toString(),
        username,
        message,
        time,
        createdAt: new Date().toISOString()
      });
    }
  });

  socket.on('delete_room', async (roomId) => {
    console.log(` Deleting room: ${roomId}`);
    try {
      await deleteRoomRecord(roomId);
      activeParticipants.delete(roomId);

      // Notify everyone the room is gone
      io.emit('room_deleted', roomId);

      // Eject anyone inside
      const roomClients = io.sockets.adapter.rooms.get(roomId);
      if (roomClients) {
        io.to(roomId).emit('eject_from_room');
      }
    } catch (err) {
      console.log(' Error deleting room:', err);
    }
  });

  socket.on('create_room', async (roomData) => {
    console.log(`Creating room: ${roomData.name} (${roomData.id})`);
    try {
      // 1. Check if room ID already exists
      const result = await createRoomRecord(roomData);
      if (result.exists) {
        return socket.emit('error', 'A room with this name already exists.');
      }

      // 2. Refresh the room list for EVERYONE on the platform immediately
      const rooms = await listRooms();
      io.emit('rooms_list', rooms);
      io.emit('room_created', rooms); // Redundant for safety

      console.log(`✅ Room [${roomData.name}] created and broadcasted to all.`);
    } catch (err) {
      console.log('❌ Error creating room:', err);
      socket.emit('error', 'Server error while creating room.');
    }
  });

  socket.on('update_username', async ({ userId, newName, roomId }) => {
    try {
      // Update stored user (MongoDB or memory)
      const user = await updateUserRecord(socket.data.email, userId, newName);

      // Update in active memory if in a room
      if (roomId && activeParticipants.has(roomId)) {
        const participants = activeParticipants.get(roomId);
        const pArray = Array.from(participants);
        const updatedArray = pArray.map(p =>
          p.socketId === socket.id ? { ...p, username: newName } : p
        );
        activeParticipants.set(roomId, new Set(updatedArray));

        // Broadcast the name change specifically
        io.to(roomId).emit('nickname_changed', {
          socketId: socket.id,
          peerId: socket.peerId,
          newName: newName
        });

        broadcastRoomUpdate(roomId);
      }

      // Notify the requester
      if (user) socket.emit('user_registered', user);
    } catch (err) {
      console.log('Error updating username:', err);
    }
  });

  socket.on('toggle_media', ({ roomId, peerId, type, status }) => {
    socket.to(roomId).emit('media_status_changed', { peerId, type, status });

    // Update state in server
    const participants = activeParticipants.get(roomId);
    if (participants) {
      const pArray = Array.from(participants);
      const person = pArray.find(p => p.peerId === peerId);
      if (person) {
        if (type === 'video') person.isVideoOn = status;
        if (type === 'audio') person.isMicOn = status;
        activeParticipants.set(roomId, new Set(pArray));
      }
    }
  });

  // Resource Sharing
  socket.on('share_file', async (fileData) => {
    try {
      const resource = await addResource(fileData);
      io.to(fileData.roomId).emit('new_file', resource);
    } catch (err) {
      console.log('❌ Error sharing file:', err);
    }
  });

  socket.on('get_files', async (roomId) => {
    try {
      socket.emit('files_list', await listResources(roomId));
    } catch (err) {
      console.log('❌ Error fetching files:', err);
      socket.emit('files_list', []);
    }
  });

  socket.on('disconnecting', () => {
    const socketRooms = Array.from(socket.rooms);

    socketRooms.forEach(async (roomId) => {
      if (roomId === socket.id || roomId.startsWith('lobby_')) return;

      if (activeParticipants.has(roomId)) {
        const participants = activeParticipants.get(roomId);
        const pArray = Array.from(participants);
        const person = pArray.find(p => p.socketId === socket.id);

        if (person) {
          console.log(`👋 ${person.username} left [${roomId}]`);
          const filtered = pArray.filter(p => p.socketId !== socket.id);

          if (filtered.length === 0) {
            activeParticipants.delete(roomId);
          } else {
            activeParticipants.set(roomId, new Set(filtered));
          }

          socket.to(roomId).emit('participant_left', person.peerId);
        }
      }
    });
  });

  // Pomodoro Timer Sync
  socket.on('timer_update', ({ roomId, type, timeLeft, isActive, mode }) => {
    socket.to(roomId).emit('sync_timer', { type, timeLeft, isActive, mode });
  });

  // Whiteboard Sync
  socket.on('draw-line', (data) => {
    socket.to(data.roomId).emit('draw-line', data);
  });

  socket.on('clear-canvas', (roomId) => {
    socket.to(roomId).emit('clear-canvas');
  });

  socket.on('toggle_hand', ({ roomId, peerId, status }) => {
    socket.to(roomId).emit('hand_status_changed', { peerId, status });
  });

  socket.on('get_study_summary', async (roomId) => {
    try {
      const room = await findRoom(roomId);
      const recentMessages = await listRecentMessages(roomId, 20);
      const files = await listResources(roomId, 5);

      const messageText = recentMessages.map(m => `[${m.username}]: ${m.message}`).join('\n');
      const fileNames = files.map(f => f.fileName).join(', ');

      const geminiKey = process.env.GEMINI_API_KEY;
      let summary;

      if (geminiKey) {
        const prompt = `You are an AI study assistant. Analyze the following study session chat transcript and shared resources, then return a JSON summary with exactly these fields:
{
  "topic": "string (session topic derived from messages)",
  "duration": "string (estimated duration, e.g. '45 Minutes')",
  "overview": "string (2-3 sentence summary of what was covered)",
  "points": ["string (4-6 key takeaways as bullet points)"],
  "references": ["string (relevant file names or discussed topics)"]
}

Return ONLY valid JSON. No markdown, no code fences, no explanation.

Room name: ${room ? room.name : 'Study Session'}
Shared files: ${fileNames || 'None'}

Chat transcript:
${messageText || 'No messages yet.'}`;

        const geminiModel = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel}:generateContent?key=${geminiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              generationConfig: {
                temperature: 0.4,
                maxOutputTokens: 1024
              }
            })
          }
        );

        const responseText = await resp.text();

        if (!resp.ok) {
          console.error(`Gemini API error ${resp.status}: ${responseText}`);
          throw new Error(`Gemini API ${resp.status}: ${responseText}`);
        }

        const data = JSON.parse(responseText);
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';

        // Strip any markdown code fences the model adds
        const cleaned = rawText.replace(/```(?:json)?\s*\n?/gi, '').trim();
        summary = JSON.parse(cleaned);
      } else {
        console.log('ℹ️ GEMINI_API_KEY not set. Set it in your Render environment variables for AI summaries.');
        summary = {
          topic: room ? room.name : "Study Session",
          duration: "45 Minutes",
          overview: "AI summarization is not configured. Set GEMINI_API_KEY in server environment variables to enable real AI summaries.",
          points: ["Enable GEMINI_API_KEY for AI-powered summarization."],
          references: ["N/A"]
        };
      }

      socket.emit('summary_result', summary);
    } catch (err) {
      console.error("Summary generation error:", err.message);
      socket.emit('summary_result', {
        topic: "Summary Unavailable",
        duration: "N/A",
        overview: "Failed to generate AI summary. Check that GEMINI_API_KEY is set correctly in your server environment.",
        points: ["Ensure GEMINI_API_KEY env var is set on Render", "The API key must have access to the Gemini 2.0 Flash model", "Check server logs for details"],
        references: []
      });
    }
  });

  // Editor & Whiteboard Sync
  socket.on('whiteboard_update', (data) => {
    socket.to(data.roomId).emit('whiteboard_update', data);
  });

  socket.on('code_update', (data) => {
    socket.to(data.roomId).emit('code_update', data);
  });

  socket.on('code_change', (data) => {
    socket.to(data.roomId).emit('code_change', data);
  });

  socket.on('code_run_result', (data) => {
    socket.to(data.roomId).emit('code_run_result', data);
  });

  // Cleanup session on disconnect
  socket.on('disconnect', () => {
    const email = socket.data.email;
    if (email && activeUserSessions.get(email) === socket.id) {
      activeUserSessions.delete(email);
      console.log(`👋 Session freed for ${email}`);
    }
  });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n VIDEO CALL SERVER RUNNING ON PORT ${PORT}`);
});
