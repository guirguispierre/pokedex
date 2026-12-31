const { ContextMenuCommandBuilder, ApplicationCommandType } = require('discord.js');
const { addContext } = require('../services/addContext');

const data = new ContextMenuCommandBuilder()
  .setName('Add to Pokedex context')
  .setType(ApplicationCommandType.Message);

module.exports = { data, requiresFirebase: true, execute: addContext };
