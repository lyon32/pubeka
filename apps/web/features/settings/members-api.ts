'use client';
// Lecture de l'équipe de l'espace : partagée par l'écran Équipe et par le choix des membres gardés avant de payer.
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { apiFetch } from '../../lib/api';

export const MemberSchema = z.object({
  profile_id: z.string(),
  email: z.string().optional(),
  name: z.string().optional(),
  role: z.enum(['owner', 'editor', 'viewer']),
});
export type Member = z.infer<typeof MemberSchema>;
const MembersSchema = z.object({ data: z.array(MemberSchema) });

export const membersKey = (workspaceId: string) => ['members', workspaceId] as const;

export function memberLabel(member: Pick<Member, 'name' | 'email' | 'profile_id'>): string {
  return member.name !== undefined && member.name !== ''
    ? member.name
    : (member.email ?? member.profile_id);
}

export function useMembers(workspaceId: string, enabled = true) {
  return useQuery({
    queryKey: membersKey(workspaceId),
    enabled,
    queryFn: async () => (await apiFetch(`/workspaces/${workspaceId}/members`, MembersSchema)).data,
  });
}
