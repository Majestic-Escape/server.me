// A listing's check-in / check-out hour ("14") as mails show it ("2 p.m.").
export function changeTime(num) {
  // no hour set ("" / null): nothing, never "12 a.m." (Number("") is 0)
  if (num === null || num === undefined || String(num).trim() === "") return "";
  const h = Number(num);
  if (!Number.isInteger(h) || h < 0 || h > 23) return "";
  if (h === 0) return "12 a.m.";
  if (h === 12) return "12 p.m.";
  return h > 12 ? `${h - 12} p.m.` : `${h} a.m.`;
}
