const IDENTITY_DISCLOSURE = "I'm Pokedex, an automated bot that collects bug reports for the engineering team.";

function hasTicketNumber(number) {
  return Number.isSafeInteger(number) && number >= 0;
}

function numberList(numbers) {
  const tags = numbers.filter(hasTicketNumber).map(n => `#${n}`);
  if (tags.length < 3) return tags.join(' and ');
  return `${tags.slice(0, -1).join(', ')}, and ${tags.at(-1)}`;
}

// Preserve the primary slot even when only the children have ticket numbers.
function filingSummary(numbers) {
  if (numbers.length && numbers.every(hasTicketNumber)) return `Filed as ${numberList(numbers)}.`;
  if (numbers.length <= 1) return 'Report filed. Ticket number unavailable.';

  const [primary, ...children] = numbers;
  const missing = children.filter(n => !hasTicketNumber(n)).length;
  const lines = [`Filed ${numbers.length} tickets.`];
  lines.push(hasTicketNumber(primary) ? `Main ticket #${primary}.` : 'Main ticket number unavailable.');
  const others = numberList(children);
  if (others) lines.push(`Also filed ${others}.`);
  if (missing === 1) lines.push('One additional ticket number is unavailable.');
  if (missing > 1) lines.push(`${missing} additional ticket numbers are unavailable.`);
  return lines.join(' ');
}

function buildReceipt(numbers, fields = {}) {
  const lines = [filingSummary(numbers)];
  for (const [label, value] of [
    ['Issue', fields.summary], ['Expected', fields.expected], ['Actual', fields.actual], ['Scope', fields.scope],
  ]) {
    if (typeof value === 'string' && value.trim()) lines.push(`- **${label}** ${value.trim()}`);
  }
  const receipt = lines.join('\n');
  return receipt.length > 2000 ? `${receipt.slice(0, 1999)}…` : receipt;
}

function buildTurnCapNotice() {
  return "That's all my questions. To add details later, use `/addcontext` in this thread or right-click your own message and choose **Add to Pokedex context**.";
}

module.exports = { IDENTITY_DISCLOSURE, buildReceipt, numberList, buildTurnCapNotice };
