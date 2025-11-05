const express = require('express');
const cors = require('cors');
const { createProxyMiddleware } = require('http-proxy-middleware');
const WebSocket = require('ws');
const crypto = require('crypto');
const expressWs = require('express-ws');
// 加载环境变量（科大讯飞鉴权与端口配置）
try { require('dotenv').config(); } catch {}

const app = express();

// 初始化 express-ws
expressWs(app);

// 科大讯飞配置（从环境变量读取）
const XUNFEI_CONFIG = {
  ASR: {
    appId: process.env.XFY_ASR_APP_ID || process.env.XFY_APP_ID || 'YOUR_ASR_APP_ID',
    apiKey: process.env.XFY_ASR_API_KEY || 'YOUR_ASR_API_KEY',
    apiSecret: process.env.XFY_ASR_API_SECRET || 'YOUR_ASR_API_SECRET',
    host: process.env.XFY_ASR_HOST || 'iat-api.xfyun.cn',
    path: process.env.XFY_ASR_PATH || '/v2/iat',
  },
  TTS: {
    appId: process.env.XFY_TTS_APP_ID || process.env.XFY_APP_ID || 'YOUR_TTS_APP_ID',
    apiKey: process.env.XFY_TTS_API_KEY || 'YOUR_TTS_API_KEY',
    apiSecret: process.env.XFY_TTS_API_SECRET || 'YOUR_TTS_API_SECRET',
    host: process.env.XFY_TTS_HOST || 'tts-api.xfyun.cn',
    path: process.env.XFY_TTS_PATH || '/v2/tts',
  },
};

// 启用CORS
// 开发环境CORS放行常见端口，生产按需收敛
const allowedOrigins = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:7025',
  'http://127.0.0.1:7025',
];
app.use(cors({
  origin: function (origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(null, true);
    }
  },
  credentials: true,
}));

app.use(express.json());
app.use(express.raw({ type: 'audio/*', limit: '10mb' }));


// 配置静态文件托管
app.use(express.static('./'));

// 设置默认首页路由
app.get('/', (req, res) => {
  res.send('Proxy server is running');
});


// 生成WebSocket认证URL
function generateWebSocketUrl(config, path) {

    const host = config.host;
    // 使用RFC1123格式的时间戳
    const now = new Date();
    const date = now.toUTCString().replace(/GMT/, 'GMT');
    const algorithm = 'hmac-sha256';
    const headers = 'host date request-line';
    const signatureOrigin = `host: ${host}\ndate: ${date}\nGET ${path} HTTP/1.1`;

    const signature = crypto.createHmac('sha256', config.apiSecret)
        .update(signatureOrigin)
        .digest('base64');


    const authorization = `api_key="${config.apiKey}", algorithm="${algorithm}", headers="${headers}", signature="${signature}"`;

    const params = new URLSearchParams({
        authorization: Buffer.from(authorization).toString('base64'),
        date: date,
        host: host
    });

    const finalUrl = `wss://${host}${path}?${params.toString()}`;
    return finalUrl;
}

// 语音识别WebSocket代理
app.ws('/asr', (ws, req) => {
    // 检查配置

    if (!XUNFEI_CONFIG.ASR.appId || XUNFEI_CONFIG.ASR.appId === 'YOUR_ASR_APP_ID') {
        ws.send(JSON.stringify({ error: 'ASR配置错误: appId未设置' }));
        return;
    }

    const url = generateWebSocketUrl(XUNFEI_CONFIG.ASR, XUNFEI_CONFIG.ASR.path);

    const xunfeiWs = new WebSocket(url);

    xunfeiWs.on('open', () => {
        console.log('ASR 科大讯飞WebSocket连接成功');
        // 发送首帧参数
        const params = {
            common: {
                app_id: XUNFEI_CONFIG.ASR.appId
            },
            business: {
                language: 'zh_cn',
                domain: 'iat',
                accent: 'mandarin',
                // VAD静音结束阈值，与demo保持一致（单位ms）
                vad_eos: 1500,
                // 启用增量识别，实时返回中间结果
                dwa: 'wpgs'
            },
            data: {
                status: 0,
                format: 'audio/L16;rate=16000',
                encoding: 'raw'
            }
        };
        xunfeiWs.send(JSON.stringify(params));
    });

    xunfeiWs.on('message', (data) => {
        try {
            const response = JSON.parse(data);
            ws.send(data);
        } catch (error) {
            ws.send(data);
        }
    });

    xunfeiWs.on('error', (error) => {
        ws.send(JSON.stringify({ error: error.message }));
    });

    xunfeiWs.on('close', (code, reason) => {
        console.log('语音识别WebSocket关闭:', code, reason.toString());
        ws.close();
    });

    ws.on('message', (data) => {
        if (xunfeiWs.readyState === WebSocket.OPEN) {
            xunfeiWs.send(data);
        }
    });

    ws.on('close', () => {
        if (xunfeiWs.readyState === WebSocket.OPEN) {
            xunfeiWs.close();
        }
    });
});


const INTERNAL_TTS_TARGET = process.env.INTERNAL_TTS_TARGET || '';
if (INTERNAL_TTS_TARGET) {
  app.use(
    '/tts-proxy',
    createProxyMiddleware({
      target: INTERNAL_TTS_TARGET,
      changeOrigin: true,
      pathRewrite: { '^/tts-proxy': '/tts' },
      ws: true,
      onProxyRes(proxyRes) {
        proxyRes.headers['Access-Control-Allow-Origin'] = '*';
        proxyRes.headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
        proxyRes.headers['Access-Control-Allow-Headers'] = 'Content-Type';
      },
    })
  );
}

const PORT = Number(process.env.PROXY_PORT || 3001);
app.listen(PORT, () => {
    console.log(`代理服务器运行在 http://localhost:${PORT}`);
    console.log(`ASR WebSocket: ws://localhost:${PORT}/asr`);
    console.log(`TTS WebSocket: ws://localhost:${PORT}/tts-ws`);
});

// 语音合成WebSocket代理
app.ws('/tts-ws', (ws, req) => {
    const url = generateWebSocketUrl(XUNFEI_CONFIG.TTS, XUNFEI_CONFIG.TTS.path);
    const xunfeiWs = new WebSocket(url);

    xunfeiWs.on('open', () => {
        console.log('TTS WebSocket连接到讯飞成功');
        ws.send(JSON.stringify({ status: 'connected' }));
    });

    xunfeiWs.on('message', (data) => {
        try {
            // console.log('收到讯飞TTS响应:', data.toString());
            const response = JSON.parse(data.toString());
            if (response.data && response.data.audio) {
                // 转发音频数据
                ws.send(JSON.stringify({
                    type: 'audio',
                    data: response.data.audio,
                    status: response.data.status
                }));
            } else {
                // 转发其他响应
                ws.send(JSON.stringify(response));
            }
        } catch (error) {
            console.log('非JSON数据，作为字符串转发:', data.toString());
            ws.send(data.toString());
        }
    });

    xunfeiWs.on('error', (error) => {
        console.error('TTS WebSocket错误:', error);
        ws.send(JSON.stringify({ error: error.message }));
    });

    xunfeiWs.on('close', () => {
        console.log('TTS WebSocket连接关闭');
        ws.close();
    });

    ws.on('message', (data) => {
        try {
            const message = JSON.parse(data);
            if (message.action === 'connect') {
                // 前端请求连接，等待讯飞WebSocket打开
                return;
            }

            // 转发到讯飞WebSocket
            if (xunfeiWs.readyState === WebSocket.OPEN) {
                // 确保请求参数符合格式要求
                if (!message.common) {
                    message.common = {};
                }
                message.common.app_id = XUNFEI_CONFIG.TTS.appId;

                // 确保business字段存在
                if (!message.business) {
                    message.business = {
                        aue: 'raw',
                        vcn: 'x4_yezi',
                        pitch: 50,
                        speed: 50
                    };
                }

                // 确保data字段存在且包含必要参数
                if (!message.data) {
                    message.data = {
                        status: 0,
                        text: ''
                    };
                } else if (message.data.text === undefined || message.data.text === null) {
                    // 如果text为空，可能导致错误
                    console.error('警告: 请求中缺少text参数');
                    message.data.text = '';
                }

                xunfeiWs.send(JSON.stringify(message));
            } else {
                console.log('讯飞WebSocket未连接，状态:', xunfeiWs.readyState);
            }
        } catch (error) {
            ws.send(JSON.stringify({ error: error.message }));
        }
    });

    ws.on('close', () => {
        if (xunfeiWs.readyState === WebSocket.OPEN) {
            xunfeiWs.close();
        }
    });
});
