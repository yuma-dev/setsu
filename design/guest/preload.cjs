'use strict';
// fixture first, the shared preload skips the live audio bridge when it is there
window.mixStudy = require('./mix.cjs').createMixer();
require('../../preload.js');
