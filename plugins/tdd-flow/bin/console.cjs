'use strict';
const crypto = require('crypto');

// Stable short id of a project, shared by the CLI and the console.
const projectId = (p) => crypto.createHash('sha256').update(p).digest('hex').slice(0, 12);

module.exports = { projectId };
