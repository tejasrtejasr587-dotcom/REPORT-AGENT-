'use strict';

const host = require('./src/vscode/extensionHost');

module.exports = {
  activate: host.activate,
  deactivate: host.deactivate,
};
