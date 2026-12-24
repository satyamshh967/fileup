const express = require('express');
const router = express.Router();
const store = require('../store');
const discovery = require('../discovery');

// Devices register and exchange offers/answers/ICE over the WebSocket only, where
// the server knows which device sent each message. (The old REST relay let any
// client claim to be any device.)

// List active peers
router.get('/peers', (req, res) => {
  const excludeId = req.query.exclude;
  const peers = store.listDevices(excludeId);
  return res.json({ peers });
});

// List LAN discovered nodes via UDP
router.get('/discovery', (req, res) => {
  const nodes = discovery.getDiscoveredNodes();
  return res.json({ nodes });
});

module.exports = router;
