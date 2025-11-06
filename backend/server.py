from fastapi import FastAPI, APIRouter, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from dotenv import load_dotenv
from starlette.middleware.cors import CORSMiddleware
from motor.motor_asyncio import AsyncIOMotorClient
import os
import logging
import json
from pathlib import Path
from pydantic import BaseModel, Field, ConfigDict
from typing import List, Dict, Optional
import uuid
from datetime import datetime, timezone

ROOT_DIR = Path(__file__).parent
load_dotenv(ROOT_DIR / '.env')

# MongoDB connection
mongo_url = os.environ['MONGO_URL']
client = AsyncIOMotorClient(mongo_url)
db = client[os.environ['DB_NAME']]

# Create the main app
app = FastAPI()

# Create a router with the /api prefix
api_router = APIRouter(prefix="/api")

# Connection manager for WebSocket
class ConnectionManager:
    def __init__(self):
        self.active_connections: Dict[str, WebSocket] = {}
        self.user_info: Dict[str, dict] = {}
    
    async def connect(self, websocket: WebSocket, user_id: str, username: str, color: str):
        await websocket.accept()
        self.active_connections[user_id] = websocket
        self.user_info[user_id] = {
            "username": username,
            "color": color,
            "connected_at": datetime.now(timezone.utc).isoformat()
        }
        # Broadcast new user joined
        await self.broadcast_user_list()
    
    def disconnect(self, user_id: str):
        if user_id in self.active_connections:
            del self.active_connections[user_id]
        if user_id in self.user_info:
            del self.user_info[user_id]
    
    async def send_personal_message(self, message: dict, user_id: str):
        if user_id in self.active_connections:
            await self.active_connections[user_id].send_json(message)
    
    async def broadcast(self, message: dict, exclude_user: Optional[str] = None):
        disconnected = []
        for user_id, connection in self.active_connections.items():
            if user_id != exclude_user:
                try:
                    await connection.send_json(message)
                except:
                    disconnected.append(user_id)
        
        # Clean up disconnected users
        for user_id in disconnected:
            self.disconnect(user_id)
    
    async def broadcast_user_list(self):
        user_list = [
            {"userId": uid, **info}
            for uid, info in self.user_info.items()
        ]
        await self.broadcast({
            "type": "user_list",
            "users": user_list
        })
    
    def get_online_users(self) -> List[dict]:
        return [
            {"userId": uid, **info}
            for uid, info in self.user_info.items()
        ]

manager = ConnectionManager()

# Define Models
class DrawingSession(BaseModel):
    model_config = ConfigDict(extra="ignore")
    
    id: str = Field(default_factory=lambda: str(uuid.uuid4()))
    session_name: str
    created_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    canvas_data: Optional[str] = None

class DrawingSessionCreate(BaseModel):
    session_name: str

# API Routes
@api_router.get("/")
async def root():
    return {"message": "Collaborative Drawing Canvas API"}

@api_router.get("/sessions", response_model=List[DrawingSession])
async def get_sessions():
    sessions = await db.drawing_sessions.find({}, {"_id": 0}).to_list(1000)
    for session in sessions:
        if isinstance(session.get('created_at'), str):
            session['created_at'] = datetime.fromisoformat(session['created_at'])
    return sessions

@api_router.post("/sessions", response_model=DrawingSession)
async def create_session(input: DrawingSessionCreate):
    session_obj = DrawingSession(**input.model_dump())
    doc = session_obj.model_dump()
    doc['created_at'] = doc['created_at'].isoformat()
    await db.drawing_sessions.insert_one(doc)
    return session_obj

@api_router.get("/online-users")
async def get_online_users():
    return {"users": manager.get_online_users()}

# WebSocket endpoint - add /api prefix for Kubernetes routing
@app.websocket("/api/ws/{user_id}")
async def websocket_endpoint(websocket: WebSocket, user_id: str):
    # Get username and color from query params
    username = websocket.query_params.get('username', f'User-{user_id[:6]}')
    color = websocket.query_params.get('color', '#000000')
    
    await manager.connect(websocket, user_id, username, color)
    
    try:
        # Send initial state to the new user
        await manager.send_personal_message({
            "type": "connected",
            "userId": user_id,
            "username": username,
            "color": color,
            "users": manager.get_online_users()
        }, user_id)
        
        # Broadcast to all users that someone joined
        await manager.broadcast({
            "type": "user_joined",
            "userId": user_id,
            "username": username,
            "color": color
        }, exclude_user=user_id)
        
        while True:
            data = await websocket.receive_text()
            message = json.loads(data)
            
            # Handle different message types
            if message.get('type') == 'draw':
                # Broadcast drawing data to all other users
                await manager.broadcast(message, exclude_user=user_id)
            
            elif message.get('type') == 'cursor':
                # Broadcast cursor position
                message['userId'] = user_id
                await manager.broadcast(message, exclude_user=user_id)
            
            elif message.get('type') == 'undo':
                # Broadcast undo action
                message['userId'] = user_id
                await manager.broadcast(message)
            
            elif message.get('type') == 'redo':
                # Broadcast redo action
                message['userId'] = user_id
                await manager.broadcast(message)
            
            elif message.get('type') == 'clear':
                # Broadcast clear canvas
                message['userId'] = user_id
                await manager.broadcast(message)
            
            elif message.get('type') == 'ping':
                # Respond with pong for latency measurement
                await manager.send_personal_message({
                    'type': 'pong',
                    'timestamp': message.get('timestamp')
                }, user_id)
    
    except WebSocketDisconnect:
        manager.disconnect(user_id)
        await manager.broadcast({
            "type": "user_left",
            "userId": user_id
        })
        await manager.broadcast_user_list()
    except Exception as e:
        logging.error(f"WebSocket error for user {user_id}: {e}")
        manager.disconnect(user_id)

# Include the router in the main app
app.include_router(api_router)

app.add_middleware(
    CORSMiddleware,
    allow_credentials=True,
    allow_origins=os.environ.get('CORS_ORIGINS', '*').split(','),
    allow_methods=["*"],
    allow_headers=["*"],
)

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s'
)
logger = logging.getLogger(__name__)

@app.on_event("shutdown")
async def shutdown_db_client():
    client.close()