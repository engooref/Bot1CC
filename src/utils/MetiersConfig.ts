/** Un métier : libellé affiché, emoji de réaction et rôle Discord associé. */
export interface Metier {
  nom: string;
  emoji: string;
  roleId: string;
}

/**
 * Valide le contenu de `config/metiers.json` (tableau de `{ nom, emoji, roleId }`).
 * Les entrées invalides et les doublons d'emoji ou de rôle sont ignorés ; `erreurs` les décrit.
 */
export function parseMetiers(raw: unknown): { metiers: Metier[]; erreurs: string[] } {
  const erreurs: string[] = [];
  const metiers: Metier[] = [];
  if (!Array.isArray(raw)) {
    return { metiers, erreurs: ['Le fichier doit contenir un tableau JSON.'] };
  }
  const emojis = new Set<string>();
  const roles = new Set<string>();
  raw.forEach((item, i) => {
    const n = i + 1;
    const o = (item ?? {}) as Record<string, unknown>;
    const nom = typeof o.nom === 'string' ? o.nom.trim() : '';
    const emoji = typeof o.emoji === 'string' ? o.emoji.trim() : '';
    const roleId = typeof o.roleId === 'string' ? o.roleId.trim() : '';
    if (!nom || !emoji || !/^\d{15,25}$/.test(roleId)) {
      erreurs.push(`Entrée ${n} ignorée : nom, emoji et roleId (identifiant numérique) sont obligatoires.`);
      return;
    }
    if (emojis.has(emoji) || roles.has(roleId)) {
      erreurs.push(`Entrée ${n} ignorée : emoji ou rôle déjà utilisé par un autre métier.`);
      return;
    }
    emojis.add(emoji);
    roles.add(roleId);
    metiers.push({ nom, emoji, roleId });
  });
  return { metiers, erreurs };
}
