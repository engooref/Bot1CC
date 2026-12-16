import { Ambassade, AMBASSADE_SETTINGS } from '../constants/Ambassade.js';
import { settingsService } from '../services/SettingsService.js';

/** Ambassades dont le rôle Ambassadeur figure parmi les rôles donnés ; une ambassade sans rôle configuré est ignorée. */
export async function ambassadesForRoles(roleIds: Iterable<string>): Promise<Ambassade[]> {
    const held = new Set(roleIds);
    const result: Ambassade[] = [];
    for (const ambassade of Object.values(Ambassade)) {
        const roleId = await settingsService.getString(AMBASSADE_SETTINGS[ambassade].roleAmbassadeur);
        if (roleId && held.has(roleId)) result.push(ambassade);
    }
    return result;
}
