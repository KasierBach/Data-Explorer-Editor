export interface ComposerMember {
    userId: string;
    email: string;
    username?: string | null;
    firstName?: string | null;
    lastName?: string | null;
    avatarUrl?: string | null;
}

/** Best short handle for @-mentions: username, then first name, then email. */
export function mentionHandle(member: ComposerMember): string {
    return member.username || member.firstName || member.email;
}
