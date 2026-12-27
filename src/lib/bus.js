// In-process pub/sub. With several instances this would become Redis pub/sub.
const { EventEmitter } = require('events');
const bus = new EventEmitter();
bus.setMaxListeners(0);
module.exports = bus;
