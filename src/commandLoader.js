const fs = require('fs');
const path = require('path');

// Slash commands and context menus are both dispatched by data.name.
// A service requirement can apply to the whole command or just named subcommands.
function loadCommands(dir = path.join(__dirname, 'commands')) {
  const map = new Map();
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.js'));
  for (const file of files) {
    const filePath = path.join(dir, file);
    const mod = require(filePath);
    if (!mod || !mod.data || typeof mod.data.name !== 'string') {
      throw new Error(`Command file ${file} must export { data } with a string name`);
    }
    if (typeof mod.execute !== 'function') {
      throw new Error(`Command file ${file} must export an execute() function`);
    }
    if (map.has(mod.data.name)) {
      throw new Error(`Duplicate command name "${mod.data.name}" (from ${file})`);
    }
    for (const key of ['requiresFirebase', 'requiresOpenRouter']) {
      const requirement = mod[key];
      if (requirement === undefined || typeof requirement === 'boolean') continue;
      if (!Array.isArray(requirement) || !requirement.every(name => mod.data.options?.some(opt => opt.name === name))) {
        throw new Error(`Invalid ${key} in ${file}: expected a boolean or subcommand names`);
      }
    }
    map.set(mod.data.name, mod);
  }
  return map;
}

// Discord registration payload for all loaded commands, derived from the map so it
// can never drift from what actually dispatches.
function toRegistrationBody(commandMap) {
  return [...commandMap.values()].map(cmd => cmd.data.toJSON());
}

module.exports = { loadCommands, toRegistrationBody };
