// The one catch every fire-and-forget promise in src/ ends in (P30-S05). On Orca one worker hosts
// every project, and a single unhandled rejection kills it — every live run with it (research 25 Q3,
// `probe.rejection`). So a promise nobody awaits ends in `.catch(logRejection('<site>'))`: it logs,
// naming the site, and never rejects. test/floating-promises.test.js keeps it so.
const logRejection = (site) => (e) => console.error(`plan-runner: ${site} rejected:`, e);

module.exports = { logRejection };
