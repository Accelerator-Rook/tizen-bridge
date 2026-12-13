# tizen-bridge (Claude Bridge)

TizenBrew app module for a Samsung Tizen TV. Its background service listens on port 8765 on the LAN.

- `GET /health`: unauthenticated liveness check
- `GET /pair`: returns the access token once, only while pairing is open (first start, or after pressing RED in the on-TV app)
- `GET /caps`: capability report (Node version, platform, uid, whether `tizen` is defined, memory). Pure-JS checks only; probe anything else with `/eval`
- `POST /exec`: disabled (410). Spawning processes crashes the TizenBrew service on a Tizen 5.5 TV.
- `POST /eval {"code": "..."}`: run JS in the service context (`tizen`, `require`, `process`, `store` in scope)

All endpoints except `/health` and `/pair` need `Authorization: Bearer <token>`. The token is generated on the TV and stored in `/home/owner/share/claude-bridge/token`. It is never in this repo.
