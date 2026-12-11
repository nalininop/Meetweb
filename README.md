# Meetly - online meeting app

Video calls, chat, screen sharing, recording and host controls. No dependencies, just Node.js 16+.

## Run
    node server.js          # then open http://localhost:3000
Open the link in two tabs/devices, click "New meeting", then share the invite link.

## Features
- HD video/audio calls (WebRTC, up to 12 people), device picker, lobby preview
- Screen sharing (auto-spotlight), grid / spotlight layouts, pin any tile
- Chat: everyone or private, file/image sharing, emoji, typing indicator, history for late joiners
- Reactions, raise hand, active-speaker highlight
- Local recording of the meeting (saved as .webm)
- Host controls: mute one/all, remove, make host, lock meeting, end for all
- Keyboard shortcuts: M mic, V camera, S share, H hand, C chat

## Going online
- Browsers require HTTPS for camera/mic (localhost is exempt). Deploy behind HTTPS
  (Render, Railway, Fly.io, or a VPS with Caddy/nginx). Disable proxy buffering for /events.
- For users behind strict firewalls add a TURN server:
    TURN_URL=turn:your.host:3478 TURN_USER=user TURN_PASS=pass node server.js
- Mesh WebRTC suits small meetings; for 15+ people use an SFU (LiveKit, mediasoup).
