const { SlashCommandBuilder } = require('discord.js');
const { addContext } = require('../services/addContext');

const data = new SlashCommandBuilder()
  .setName('addcontext')
  .setDescription('Add extra context to a filed Pokedex issue (run inside the issue thread)')
  .addStringOption(opt =>
    opt.setName('text')
      .setDescription('What you want the triage team to know')
      .setRequired(true)
      .setMaxLength(1024));

module.exports = { data, requiresFirebase: true, execute: addContext };
