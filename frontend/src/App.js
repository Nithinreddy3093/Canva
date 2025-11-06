import { useState, useEffect, useRef, useCallback } from 'react';
import '@/App.css';
import { Button } from '@/components/ui/button';
import { Slider } from '@/components/ui/slider';
import { Separator } from '@/components/ui/separator';
import { Card } from '@/components/ui/card';
import { Eraser, Brush, Undo2, Redo2, Trash2, Users, Palette, Wifi, WifiOff } from 'lucide-react';
import { toast } from 'sonner';

const BACKEND_URL = process.env.REACT_APP_BACKEND_URL;
const WS_URL = BACKEND_URL.replace('https://', 'wss://').replace('http://', 'ws://');

// Constants for optimization
const CURSOR_THROTTLE_MS = 50; // Throttle cursor updates
const DRAW_BATCH_SIZE = 10; // Batch draw points before sending
const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_DELAY_MS = 2000;

const COLORS = [
  '#000000', '#FF6B6B', '#4ECDC4', '#45B7D1', '#FFA07A',
  '#98D8C8', '#F7DC6F', '#BB8FCE', '#85C1E2', '#F8B88B'
];

const TOOLS = {
  BRUSH: 'brush',
  ERASER: 'eraser'
};

function App() {
  const canvasRef = useRef(null);
  const [isDrawing, setIsDrawing] = useState(false);
  const [currentTool, setCurrentTool] = useState(TOOLS.BRUSH);
  const [currentColor, setCurrentColor] = useState(COLORS[0]);
  const [brushSize, setBrushSize] = useState(3);
  const [ws, setWs] = useState(null);
  const [userId] = useState(() => `user-${Math.random().toString(36).substr(2, 9)}`);
  const [username, setUsername] = useState('');
  const [isConnected, setIsConnected] = useState(false);
  const [onlineUsers, setOnlineUsers] = useState([]);
  const [remoteCursors, setRemoteCursors] = useState({});
  const [reconnectAttempts, setReconnectAttempts] = useState(0);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [fps, setFps] = useState(60);
  const [latency, setLatency] = useState(0);
  const [showMetrics, setShowMetrics] = useState(false);
  
  // Drawing history for undo/redo with operation tracking
  const historyRef = useRef([]);
  const historyStepRef = useRef(0);
  const lastPointRef = useRef(null);
  const drawBatchRef = useRef([]);
  const lastCursorSendRef = useRef(0);
  const reconnectTimeoutRef = useRef(null);
  const wsRef = useRef(null);

  // Generate random username and color
  useEffect(() => {
    const randomName = `Artist-${Math.floor(Math.random() * 1000)}`;
    const randomColor = COLORS[Math.floor(Math.random() * COLORS.length)];
    setUsername(randomName);
    setCurrentColor(randomColor);
  }, []);

  // FPS Monitor
  useEffect(() => {
    let frameCount = 0;
    let lastTime = performance.now();
    
    const measureFPS = () => {
      frameCount++;
      const currentTime = performance.now();
      
      if (currentTime >= lastTime + 1000) {
        setFps(Math.round((frameCount * 1000) / (currentTime - lastTime)));
        frameCount = 0;
        lastTime = currentTime;
      }
      
      requestAnimationFrame(measureFPS);
    };
    
    const animationId = requestAnimationFrame(measureFPS);
    return () => cancelAnimationFrame(animationId);
  }, []);

  // Latency monitor via ping-pong
  useEffect(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    
    const pingInterval = setInterval(() => {
      const pingTime = Date.now();
      ws.send(JSON.stringify({ type: 'ping', timestamp: pingTime }));
    }, 3000);
    
    return () => clearInterval(pingInterval);
  }, [ws]);

  // Initialize canvas with optimization
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d', {
      willReadFrequently: true, // Optimize for frequent getImageData calls
      alpha: true // Need alpha for eraser to work properly
    });
    
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    ctx.scale(dpr, dpr);
    
    // Set canvas background with better performance
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    
    // Optimize canvas rendering
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    
    // Save initial state
    saveHistory();
    
    // Handle window resize
    const handleResize = () => {
      const newRect = canvas.getBoundingClientRect();
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      canvas.width = newRect.width * dpr;
      canvas.height = newRect.height * dpr;
      ctx.scale(dpr, dpr);
      ctx.putImageData(imageData, 0, 0);
    };
    
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Enhanced WebSocket connection with auto-reconnect
  const connectWebSocket = useCallback(() => {
    if (!username || isReconnecting) return;

    try {
      const websocket = new WebSocket(
        `${WS_URL}/api/ws/${userId}?username=${encodeURIComponent(username)}&color=${encodeURIComponent(currentColor)}`
      );

      websocket.onopen = () => {
        console.log('WebSocket connected');
        setIsConnected(true);
        setReconnectAttempts(0);
        setIsReconnecting(false);
        toast.success('Connected to drawing session');
      };

      websocket.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data);
          handleWebSocketMessage(message);
        } catch (error) {
          console.error('Failed to parse WebSocket message:', error);
        }
      };

      websocket.onerror = (error) => {
        console.error('WebSocket error:', error);
        setIsConnected(false);
      };

      websocket.onclose = (event) => {
        console.log('WebSocket disconnected', event.code, event.reason);
        setIsConnected(false);
        wsRef.current = null;
        
        // Attempt reconnection
        if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          setIsReconnecting(true);
          toast.error(`Connection lost. Reconnecting... (${reconnectAttempts + 1}/${MAX_RECONNECT_ATTEMPTS})`);
          
          reconnectTimeoutRef.current = setTimeout(() => {
            setReconnectAttempts(prev => prev + 1);
            connectWebSocket();
          }, RECONNECT_DELAY_MS);
        } else {
          toast.error('Failed to reconnect. Please refresh the page.');
          setIsReconnecting(false);
        }
      };

      wsRef.current = websocket;
      setWs(websocket);
    } catch (error) {
      console.error('Failed to create WebSocket connection:', error);
      toast.error('Failed to connect to server');
    }
  }, [username, userId, currentColor, reconnectAttempts, isReconnecting]);

  useEffect(() => {
    if (username) {
      connectWebSocket();
    }

    return () => {
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
      if (wsRef.current) {
        wsRef.current.close();
      }
    };
  }, [username, connectWebSocket]);

  const handleWebSocketMessage = (message) => {
    switch (message.type) {
      case 'connected':
        setOnlineUsers(message.users || []);
        break;
      
      case 'user_list':
        setOnlineUsers(message.users || []);
        break;
      
      case 'user_joined':
        toast.success(`${message.username} joined`);
        break;
      
      case 'user_left':
        setRemoteCursors(prev => {
          const updated = { ...prev };
          delete updated[message.userId];
          return updated;
        });
        break;
      
      case 'draw':
        drawRemotePath(message.path, message.color, message.size, message.tool);
        break;
      
      case 'cursor':
        setRemoteCursors(prev => ({
          ...prev,
          [message.userId]: {
            x: message.x,
            y: message.y,
            color: message.color,
            username: message.username
          }
        }));
        break;
      
      case 'undo':
        performUndo();
        break;
      
      case 'redo':
        performRedo();
        break;
      
      case 'clear':
        clearCanvas();
        break;
      
      case 'pong':
        // Calculate latency
        if (message.timestamp) {
          const latency = Date.now() - message.timestamp;
          setLatency(latency);
        }
        break;
      
      default:
        break;
    }
  };

  const saveHistory = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    
    const ctx = canvas.getContext('2d');
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    
    // Remove any redo history
    historyRef.current = historyRef.current.slice(0, historyStepRef.current + 1);
    
    // Add new state
    historyRef.current.push(imageData);
    historyStepRef.current = historyRef.current.length - 1;
    
    // Limit history size
    if (historyRef.current.length > 50) {
      historyRef.current.shift();
      historyStepRef.current--;
    }
  };

  const performUndo = () => {
    if (historyStepRef.current > 0) {
      historyStepRef.current--;
      const canvas = canvasRef.current;
      const ctx = canvas.getContext('2d');
      ctx.putImageData(historyRef.current[historyStepRef.current], 0, 0);
    }
  };

  const performRedo = () => {
    if (historyStepRef.current < historyRef.current.length - 1) {
      historyStepRef.current++;
      const canvas = canvasRef.current;
      const ctx = canvas.getContext('2d');
      ctx.putImageData(historyRef.current[historyStepRef.current], 0, 0);
    }
  };

  const handleUndo = () => {
    performUndo();
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'undo' }));
    }
  };

  const handleRedo = () => {
    performRedo();
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'redo' }));
    }
  };

  const clearCanvas = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    
    saveHistory();
  };

  const handleClear = () => {
    clearCanvas();
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'clear' }));
    }
  };

  const getCanvasCoordinates = (e) => {
    const canvas = canvasRef.current;
    const rect = canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top
    };
  };

  // Optimized drawing with path batching
  const drawLine = useCallback((x1, y1, x2, y2, color, size, tool) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    
    const ctx = canvas.getContext('2d');
    
    ctx.lineWidth = size;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    
    // Use compositing for eraser - properly erase by making pixels transparent
    if (tool === TOOLS.ERASER) {
      ctx.save();
      ctx.globalCompositeOperation = 'destination-out';
      ctx.strokeStyle = 'rgba(0,0,0,1)'; // Color doesn't matter, alpha does
      
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      
      ctx.restore();
    } else {
      // Normal drawing
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = color;
      
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }
  }, []);

  const drawRemotePath = (path, color, size, tool) => {
    if (!path || path.length < 2) return;
    
    for (let i = 1; i < path.length; i++) {
      drawLine(
        path[i - 1].x,
        path[i - 1].y,
        path[i].x,
        path[i].y,
        color,
        size,
        tool
      );
    }
  };

  const startDrawing = (e) => {
    setIsDrawing(true);
    const coords = getCanvasCoordinates(e);
    lastPointRef.current = { path: [coords] };
  };

  const draw = useCallback((e) => {
    if (!isDrawing) return;
    
    const coords = getCanvasCoordinates(e);
    const lastPoint = lastPointRef.current.path[lastPointRef.current.path.length - 1];
    
    // Optimize: Skip if point is too close to last point (reduce noise)
    const distance = Math.sqrt(
      Math.pow(coords.x - lastPoint.x, 2) + Math.pow(coords.y - lastPoint.y, 2)
    );
    
    if (distance < 1) return; // Skip very small movements
    
    drawLine(
      lastPoint.x,
      lastPoint.y,
      coords.x,
      coords.y,
      currentColor,
      brushSize,
      currentTool
    );
    
    lastPointRef.current.path.push(coords);
    
    // Throttle cursor position updates
    const now = Date.now();
    if (ws && ws.readyState === WebSocket.OPEN && now - lastCursorSendRef.current > CURSOR_THROTTLE_MS) {
      ws.send(JSON.stringify({
        type: 'cursor',
        x: coords.x,
        y: coords.y,
        color: currentColor,
        username: username
      }));
      lastCursorSendRef.current = now;
    }
  }, [isDrawing, currentColor, brushSize, currentTool, username, ws, drawLine]);

  const stopDrawing = () => {
    if (!isDrawing) return;
    
    setIsDrawing(false);
    
    // Send the complete path to other users
    if (ws && ws.readyState === WebSocket.OPEN && lastPointRef.current) {
      ws.send(JSON.stringify({
        type: 'draw',
        path: lastPointRef.current.path,
        color: currentColor,
        size: brushSize,
        tool: currentTool
      }));
    }
    
    saveHistory();
    lastPointRef.current = null;
  };

  const handleMouseMove = useCallback((e) => {
    if (isDrawing) {
      draw(e);
    } else if (ws && ws.readyState === WebSocket.OPEN) {
      // Throttle cursor updates when not drawing
      const now = Date.now();
      if (now - lastCursorSendRef.current > CURSOR_THROTTLE_MS) {
        const coords = getCanvasCoordinates(e);
        ws.send(JSON.stringify({
          type: 'cursor',
          x: coords.x,
          y: coords.y,
          color: currentColor,
          username: username
        }));
        lastCursorSendRef.current = now;
      }
    }
  }, [isDrawing, draw, ws, currentColor, username]);

  return (
    <div className="app-container">
      {/* Header */}
      <header className="header">
        <div className="header-content">
          <div className="logo-section">
            <Palette className="logo-icon" />
            <h1 className="app-title">Collaborative Canvas</h1>
          </div>
          
          <div className="user-info">
            <div className="status-indicator">
              <div className={`status-dot ${isConnected ? 'connected' : 'disconnected'}`} />
              <span>{isConnected ? 'Connected' : isReconnecting ? 'Reconnecting...' : 'Disconnected'}</span>
            </div>
            <Separator orientation="vertical" className="separator" />
            <div className="username-display">
              <span className="username-label">You:</span>
              <span className="username" style={{ color: currentColor }}>{username}</span>
            </div>
            <Separator orientation="vertical" className="separator" />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setShowMetrics(!showMetrics)}
              className="metrics-toggle"
              data-testid="metrics-toggle-btn"
            >
              {showMetrics ? 'Hide Metrics' : 'Show Metrics'}
            </Button>
            {showMetrics && (
              <div className="metrics-display" data-testid="performance-metrics">
                <span>FPS: {fps}</span>
                <span>Latency: {latency}ms</span>
              </div>
            )}
          </div>
        </div>
      </header>

      <div className="main-content">
        {/* Toolbar */}
        <aside className="toolbar">
          <Card className="toolbar-card">
            <div className="toolbar-section">
              <h3 className="toolbar-title">Tools</h3>
              <div className="tool-buttons">
                <Button
                  data-testid="brush-tool-btn"
                  variant={currentTool === TOOLS.BRUSH ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => setCurrentTool(TOOLS.BRUSH)}
                  className="tool-btn"
                >
                  <Brush className="icon" />
                  Brush
                </Button>
                <Button
                  data-testid="eraser-tool-btn"
                  variant={currentTool === TOOLS.ERASER ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => setCurrentTool(TOOLS.ERASER)}
                  className="tool-btn"
                >
                  <Eraser className="icon" />
                  Eraser
                </Button>
              </div>
            </div>

            <Separator className="toolbar-separator" />

            <div className="toolbar-section">
              <h3 className="toolbar-title">Brush Size</h3>
              <div className="slider-container">
                <Slider
                  data-testid="brush-size-slider"
                  value={[brushSize]}
                  onValueChange={(value) => setBrushSize(value[0])}
                  min={1}
                  max={50}
                  step={1}
                  className="brush-slider"
                />
                <span className="size-value">{brushSize}px</span>
              </div>
            </div>

            <Separator className="toolbar-separator" />

            <div className="toolbar-section">
              <h3 className="toolbar-title">Colors</h3>
              <div className="color-grid">
                {COLORS.map((color) => (
                  <button
                    key={color}
                    data-testid={`color-${color}`}
                    className={`color-button ${currentColor === color ? 'active' : ''}`}
                    style={{ backgroundColor: color }}
                    onClick={() => setCurrentColor(color)}
                    aria-label={`Select color ${color}`}
                  />
                ))}
              </div>
            </div>

            <Separator className="toolbar-separator" />

            <div className="toolbar-section">
              <h3 className="toolbar-title">Actions</h3>
              <div className="action-buttons">
                <Button
                  data-testid="undo-btn"
                  variant="outline"
                  size="sm"
                  onClick={handleUndo}
                  disabled={historyStepRef.current === 0}
                  className="action-btn"
                >
                  <Undo2 className="icon" />
                  Undo
                </Button>
                <Button
                  data-testid="redo-btn"
                  variant="outline"
                  size="sm"
                  onClick={handleRedo}
                  disabled={historyStepRef.current === historyRef.current.length - 1}
                  className="action-btn"
                >
                  <Redo2 className="icon" />
                  Redo
                </Button>
                <Button
                  data-testid="clear-btn"
                  variant="outline"
                  size="sm"
                  onClick={handleClear}
                  className="action-btn clear-btn"
                >
                  <Trash2 className="icon" />
                  Clear
                </Button>
              </div>
            </div>
          </Card>
        </aside>

        {/* Canvas Area */}
        <main className="canvas-container">
          <div className="canvas-wrapper">
            <canvas
              ref={canvasRef}
              data-testid="drawing-canvas"
              className="drawing-canvas"
              onMouseDown={startDrawing}
              onMouseMove={handleMouseMove}
              onMouseUp={stopDrawing}
              onMouseLeave={stopDrawing}
            />
            
            {/* Remote Cursors */}
            {Object.entries(remoteCursors).map(([uid, cursor]) => (
              <div
                key={uid}
                className="remote-cursor"
                style={{
                  left: `${cursor.x}px`,
                  top: `${cursor.y}px`,
                  borderColor: cursor.color
                }}
              >
                <div className="cursor-label" style={{ backgroundColor: cursor.color }}>
                  {cursor.username}
                </div>
              </div>
            ))}
          </div>
        </main>

        {/* Online Users Panel */}
        <aside className="users-panel">
          <Card className="users-card">
            <div className="users-header">
              <Users className="users-icon" />
              <h3 className="users-title">Online Users</h3>
              <span className="users-count" data-testid="online-users-count">{onlineUsers.length}</span>
            </div>
            
            <Separator className="users-separator" />
            
            <div className="users-list">
              {onlineUsers.map((user) => (
                <div key={user.userId} className="user-item" data-testid={`user-${user.userId}`}>
                  <div
                    className="user-color-indicator"
                    style={{ backgroundColor: user.color }}
                  />
                  <span className="user-name">{user.username}</span>
                  {user.userId === userId && (
                    <span className="you-badge">You</span>
                  )}
                </div>
              ))}
            </div>
          </Card>
        </aside>
      </div>
    </div>
  );
}

export default App;