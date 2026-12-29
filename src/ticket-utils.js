export function createTicketTopic({ ownerId, reason, claimedBy = null, state = 'open' }) {
  return [
    `ticket-owner:${ownerId}`,
    `ticket-reason:${Buffer.from(reason, 'utf8').toString('base64url')}`,
    `ticket-claim:${claimedBy ?? '-'}`,
    `ticket-state:${state}`
  ].join(';');
}

export function parseTicketTopic(topic) {
  const legacyClosed = /^ticket-closed:(\d{17,20})$/.exec(topic ?? '');
  if (legacyClosed) {
    return { ownerId: legacyClosed[1], reason: '', claimedBy: null, state: 'closed' };
  }

  const match = /^ticket-owner:(\d{17,20})(?:;ticket-reason:([^;]*))?(?:;ticket-claim:(\d{17,20}|-))?(?:;ticket-state:(open|review|closed))?$/
    .exec(topic ?? '');
  if (!match) {
    return null;
  }

  return {
    ownerId: match[1],
    reason: match[2] ? Buffer.from(match[2], 'base64url').toString('utf8') : '',
    claimedBy: match[3] && match[3] !== '-' ? match[3] : null,
    state: match[4] ?? 'open'
  };
}

export function parseTicketReasons(value) {
  const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 1 || lines.length > 25) {
    throw new Error('Configure entre 1 et 25 motifs de ticket.');
  }

  const reasons = lines.map((line) => {
    const separator = line.indexOf('|');
    if (separator < 1) {
      throw new Error('Chaque motif doit respecter le format « Nom | Description ».');
    }
    const label = line.slice(0, separator).trim();
    const description = line.slice(separator + 1).trim();
    if (!label || label.length > 100 || !description || description.length > 100) {
      throw new Error('Chaque nom et description de motif doit contenir entre 1 et 100 caractères.');
    }
    return { label, description };
  });

  const labels = reasons.map(({ label }) => label.toLocaleLowerCase('fr'));
  if (new Set(labels).size !== labels.length) {
    throw new Error('Les noms des motifs de ticket doivent être uniques.');
  }
  return reasons;
}
