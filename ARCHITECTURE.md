# Collaborative Drawing Canvas - Architecture Documentation

## 📊 System Overview

This is a real-time collaborative drawing application built with FastAPI (backend) and React (frontend), enabling multiple users to draw simultaneously on a shared canvas with live synchronization.

## 🏗️ Architecture Diagram

```
┌─────────────────┐         WebSocket          ┌──────────────────┐
│   User Browser  │◄──────────────────────────►│  FastAPI Server  │
│   (React App)   │         (WSS/WS)           │  (Python)        │
└─────────────────┘                            └──────────────────┘
        │                                              │
        │ Canvas API                                   │
        │ (HTML5)                                      │ Motor Driver
        │                                              │
        ▼                                              ▼
┌─────────────────┐                            ┌──────────────────┐
│  Canvas Element │                            │   MongoDB        │
│  (Drawing State)│                            │  (Session Data)  │
└─────────────────┘                            └──────────────────┘
```

## 🔄 Data Flow

### 1. Drawing Event Flow

```
User Action (Mouse Move)
    │
    ▼
Capture Coordinates + Tool State
    │
    ▼
Local Canvas Update (Immediate)
    │
    ▼
Batch Points (Optimization)
    │
    ▼
Send via WebSocket (JSON)
    │
    ▼
Server Receives & Broadcasts
    │
    ▼
Other Clients Receive
    │
    ▼
Remote Canvas Update
```

### 2. State Synchronization Flow

```
User A: Draw Action
    │
    ├─► Local Canvas Update (0ms latency)
    │
    └─► WebSocket Message
            │
            ▼
        Server Broadcast
            │
            ├─► User B: Receives & Draws
            ├─► User C: Receives & Draws
            └─► User D: Receives & Draws
```

## 📡 WebSocket Protocol

### Message Types

#### 1. **Connection Messages**

**Connected Event**
```json
{
  "type": "connected",
  "userId": "user-abc123",
  "username": "Artist-42",
  "color": "#FF6B6B",
  "users": [...]
}
```

**User Joined**
```json
{
  "type": "user_joined",
  "userId": "user-xyz789",
  "username": "Artist-99",
  "color": "#4ECDC4"
}
```

**User Left**
```json
{
  "type": "user_left",
  "userId": "user-xyz789"
}
```

#### 2. **Drawing Messages**

**Draw Event** (Sent after stroke completion)
```json
{
  "type": "draw",
  "path": [
    {"x": 100, "y": 150},
    {"x": 105, "y": 155},
    {"x": 110, "y": 160}
  ],
  "color": "#FF6B6B",
  "size": 5,
  "tool": "brush"
}
```

**Cursor Position** (Throttled to 50ms)
```json
{
  "type": "cursor",
  "userId": "user-abc123",
  "x": 250,
  "y": 300,
  "color": "#FF6B6B",
  "username": "Artist-42"
}
```

#### 3. **History Messages**

**Undo**
```json
{
  "type": "undo",
  "userId": "user-abc123"
}
```

**Redo**
```json
{
  "type": "redo",
  "userId": "user-abc123"
}
```

**Clear Canvas**
```json
{
  "type": "clear",
  "userId": "user-abc123"
}
```

#### 4. **Performance Messages**

**Ping** (Latency measurement)
```json
{
  "type": "ping",
  "timestamp": 1699564800000
}
```

**Pong** (Response)
```json
{
  "type": "pong",
  "timestamp": 1699564800000
}
```

## 🔧 Global Undo/Redo Strategy

### Implementation Approach

We use a **shared canvas state history** approach where each client maintains a complete history of canvas states using ImageData snapshots.

### How It Works

1. **Local History Storage**
   ```javascript
   historyRef.current = [ImageData1, ImageData2, ImageData3, ...]
   historyStepRef.current = 2  // Current position
   ```

2. **Undo Operation**
   - User triggers undo (Ctrl+Z or button)
   - Local: Step back in history array, restore ImageData
   - Broadcast: Send undo message to all clients
   - Remote clients: Also step back in their history

3. **Redo Operation**
   - Similar to undo but steps forward
   - Synchronized across all clients

4. **New Drawing After Undo**
   - Truncates future history
   - All clients stay in sync

### Conflict Resolution

**Problem**: What if User A draws, then User B undoes?

**Solution**: 
- Each drawing operation creates a new history state
- Undo/redo operations are broadcast globally
- All clients maintain the same history sequence
- Operations are processed in order (FIFO via WebSocket)

**Edge Case Handling**:
```javascript
// When drawing after undo
historyRef.current = historyRef.current.slice(0, historyStepRef.current + 1);
// This removes "future" states and prevents desynchronization
```

## ⚡ Performance Optimizations

### 1. Canvas Rendering

**Optimization Techniques**:
```javascript
// High-frequency read optimization
const ctx = canvas.getContext('2d', {
  willReadFrequently: true,  // Optimizes getImageData calls
  alpha: false               // No transparency = faster
});

// High-quality rendering
ctx.imageSmoothingEnabled = true;
ctx.imageSmoothingQuality = 'high';

// Device pixel ratio for sharp rendering
const dpr = window.devicePixelRatio || 1;
canvas.width = rect.width * dpr;
canvas.height = rect.height * dpr;
```

**Path Optimization**:
```javascript
// Skip points too close together (reduces noise)
const distance = Math.sqrt(
  Math.pow(coords.x - lastPoint.x, 2) + 
  Math.pow(coords.y - lastPoint.y, 2)
);
if (distance < 1) return; // Skip micro-movements
```

### 2. Network Optimization

**Cursor Throttling**:
```javascript
const CURSOR_THROTTLE_MS = 50;  // Max 20 updates/second

if (now - lastCursorSendRef.current > CURSOR_THROTTLE_MS) {
  ws.send(JSON.stringify({ type: 'cursor', ... }));
  lastCursorSendRef.current = now;
}
```

**Drawing Path Batching**:
- Collect points during drawing
- Send complete path after stroke ends
- Reduces WebSocket messages from 100s to 1 per stroke

### 3. Connection Management

**Auto-Reconnection**:
```javascript
const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_DELAY_MS = 2000;

// Exponential backoff could be added:
// delay = RECONNECT_DELAY_MS * Math.pow(2, reconnectAttempts)
```

**Connection Health Monitoring**:
- Ping/pong every 3 seconds
- Measures round-trip latency
- Displays connection quality to users

## 🎯 Conflict Resolution Strategies

### Simultaneous Drawing in Same Area

**Problem**: Two users drawing at the same location

**Our Approach**: Last-write-wins (LWW)
- Drawing operations are applied in the order received
- Later strokes naturally overlap earlier ones
- Canvas compositing handles visual blending

**Why This Works**:
- Natural for drawing applications
- Simple to implement
- No complex CRDT needed
- Matches user expectations

### Global Operations (Undo/Clear)

**Problem**: User A draws, User B clicks undo

**Solution**: Broadcast-based synchronization
1. All operations broadcast to all clients
2. Operations applied in receive order
3. History maintained consistently across clients

**Potential Issue**: Race conditions during high activity

**Mitigation**:
- Operations are queued and processed sequentially
- WebSocket guarantees message order per connection
- Server can add timestamp/sequence numbers if needed

## 🚀 Scaling Considerations

### Current Architecture (< 50 users)
- Single FastAPI server
- In-memory connection management
- Works well for small teams

### Scaling to 100-1000 Users

**Approach 1: Rooms/Sessions**
```python
# Partition users into separate canvases
class RoomManager:
    rooms = {}  # room_id -> ConnectionManager
    
async def join_room(room_id, user_id, websocket):
    if room_id not in rooms:
        rooms[room_id] = ConnectionManager()
    await rooms[room_id].connect(user_id, websocket)
```

**Approach 2: Redis Pub/Sub**
```python
# Use Redis for message broadcasting
redis_client = await aioredis.create_redis_pool(...)

async def broadcast_draw(message):
    await redis_client.publish('canvas:draw', json.dumps(message))
```

**Approach 3: Multiple Backend Instances**
- Load balancer with sticky sessions
- Redis for shared state
- Horizontal scaling of FastAPI workers

### Scaling to 10,000+ Users

**WebRTC-based P2P**
- Server only for signaling
- Clients connect peer-to-peer
- Reduces server bandwidth

**WebSocket Gateway + Microservices**
- Separate WebSocket gateway
- Drawing service, user service, persistence service
- Event-driven architecture with Kafka/RabbitMQ

## 📊 Performance Metrics

### Current Implementation

**Latency**:
- Local drawing: <16ms (60 FPS)
- Remote drawing: 50-200ms (network dependent)
- Cursor updates: <50ms (throttled)

**Bandwidth**:
- Cursor updates: ~40 bytes/message × 20/sec = 800 bytes/sec
- Drawing paths: ~100-500 bytes/stroke
- History operations: ~20 bytes/operation

**Memory**:
- Canvas history: ~50 states × 2MB (1920×1080 RGBA) = ~100MB
- Optimization: Store compressed diffs instead of full images

## 🔒 Security Considerations

### Current State (MVP)
- No authentication required
- Public canvas accessible to all
- No data persistence

### Production Recommendations
1. **Authentication**: JWT tokens, session-based auth
2. **Authorization**: Canvas ownership, view/edit permissions
3. **Rate Limiting**: Prevent spam/abuse
4. **Input Validation**: Sanitize all WebSocket messages
5. **Canvas Size Limits**: Prevent memory exhaustion
6. **Message Size Limits**: Prevent large payload attacks

## 🧪 Testing Strategy

### Unit Tests
- Canvas operations (draw, erase, undo, redo)
- WebSocket message handling
- History management

### Integration Tests
- Client-server communication
- Multi-user scenarios
- Reconnection logic

### Load Tests
- Concurrent users (10, 50, 100, 500)
- Message throughput
- Latency under load

### Manual Testing Scenarios
1. Open 2+ browser windows
2. Draw simultaneously
3. Test undo/redo with multiple users
4. Disconnect and reconnect
5. Clear canvas with active users

## 📈 Future Enhancements

### Phase 2 Features
- [ ] Save/load canvas sessions
- [ ] Export as PNG/SVG
- [ ] More drawing tools (rectangle, circle, text)
- [ ] Layers support
- [ ] Drawing permissions (view-only users)

### Phase 3 Features
- [ ] Voice/video chat integration
- [ ] Canvas history replay
- [ ] AI-powered drawing suggestions
- [ ] Mobile touch support optimization
- [ ] Collaborative shape library

## 🎓 Key Learnings

### What Worked Well
1. **Path batching**: Dramatically reduced WebSocket traffic
2. **Throttled cursor updates**: Smooth without overwhelming network
3. **ImageData history**: Simple and effective undo/redo
4. **Auto-reconnection**: Improved reliability

### Challenges Faced
1. **Canvas performance**: Large canvases with many strokes
2. **History memory usage**: Full ImageData snapshots are large
3. **Synchronization edge cases**: Race conditions with rapid operations
4. **WebSocket routing**: Kubernetes ingress configuration

### Design Tradeoffs
- **Simplicity vs. Features**: Chose simpler LWW over CRDT
- **Memory vs. Performance**: Full snapshots for fast undo/redo
- **Latency vs. Bandwidth**: Throttling adds slight delay but saves bandwidth

---

**Built with ❤️ for real-time collaboration**
