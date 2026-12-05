#!/usr/bin/env node
'use strict';

// e3d-cast-mcp: Model Context Protocol server (stdio) for Cast, the
// audio/text-to-video service at https://cast.e3d.ai.
//
//   CAST_CREDIT_KEY   your credit key (e3d_cast_pay_...); optional for quote/capabilities
//   CAST_MCP_MAX_CREDITS, CAST_MCP_READ_ONLY, CAST_MCP_DOWNLOAD_DIR, CAST_API_URL: see docs/mcp.md

require('../src/mcp/server').runStdio();
