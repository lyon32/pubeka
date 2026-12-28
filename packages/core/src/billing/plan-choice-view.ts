// Lecture minimale du choix avant de payer une formule plus petite : seulement ce que l'écran « Choisis ce que tu gardes » affiche.
// Dédiée parce que `GET /pages` et `GET /members` restent fermées aux espaces verrouillés, alors que c'est justement là qu'on paie.
// L'e-mail sert de nom de repli et de précision sous le nom (deux personnes peuvent porter le même nom) ; jamais de jeton ni de date.
import { unwrap } from '@pubeka/db';
import type { MemberCtx, MemberRole } from '../context';
import { listMembers } from '../workspaces/members';

export interface PlanChoiceView {
  pages: { id: string; name: string }[];
  members: { profile_id: string; name?: string; email: string; role: MemberRole }[];
}

export async function getPlanChoice(ctx: MemberCtx): Promise<PlanChoiceView> {
  const pages = unwrap(
    await ctx.db
      .from('pages')
      .select('id, name, meta_page_id')
      .eq('workspace_id', ctx.workspace.id)
      .eq('active', true)
      .order('name', { ascending: true }),
  );
  const members = await listMembers(ctx);
  return {
    pages: pages.map((p) => ({ id: p.id, name: p.name ?? p.meta_page_id })),
    members: members.map((m) => ({
      profile_id: m.profile_id,
      ...(m.name === undefined ? {} : { name: m.name }),
      email: m.email,
      role: m.role,
    })),
  };
}
