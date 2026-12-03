import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { AiAccountPolicyService } from '../src/ai/ai-account-policy.service';
import { AiRetentionService } from '../src/ai/ai-retention.service';
import { AiChatService } from '../src/ai/ai.chat.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { UsersService } from '../src/users/users.service';

describe('DE-12 AI data lifecycle with PostgreSQL', () => {
  const prisma = new PrismaService();
  const users = new UsersService(prisma);
  const chats = new AiChatService(prisma);
  const actors: string[] = [];

  async function createActor() {
    const user = await prisma.user.create({
      data: { email: `de12-${randomUUID()}@example.test` },
    });
    actors.push(user.id);
    return user.id;
  }

  beforeAll(() => prisma.$connect());

  afterAll(async () => {
    const userId = { in: actors };
    try {
      await prisma.$transaction([
        prisma.aiGenerationFeedback.deleteMany({ where: { userId } }),
        prisma.aiGeneration.deleteMany({ where: { userId } }),
        prisma.user.deleteMany({ where: { id: userId } }),
      ]);
    } finally {
      await prisma.$disconnect();
    }
  });

  it('separates consent and the kill switch from owned chat and account deletion', async () => {
    const userId = await createActor();
    const otherId = await createActor();
    const consent = new AiAccountPolicyService(
      prisma,
      new ConfigService({ AI_KILL_SWITCH: 'false' }),
    );
    const assertBeforeRequest = consent.beforeProviderRequest(userId);
    await expect(assertBeforeRequest()).rejects.toMatchObject({
      response: { reason: 'AI_DISABLED' },
    });
    await users.updateSettings(userId, { aiEnabled: true });
    await expect(assertBeforeRequest()).resolves.toBeUndefined();

    const killed = new AiAccountPolicyService(
      prisma,
      new ConfigService({ AI_KILL_SWITCH: 'true' }),
    );
    await expect(killed.assertEnabled(userId)).rejects.toMatchObject({
      response: { reason: 'AI_DISABLED' },
    });
    expect(await consent.isEnabled(userId)).toBe(true);

    const chat = await chats.createChat(userId, { title: 'Owned fixture' });
    const attachments = [{ type: 'text', label: 'fixture.txt', data: 'mock' }];
    const message = await chats.addMessage(userId, chat.id, {
      role: 'user',
      content: 'Synthetic fixture',
      attachments,
    });
    const provider = await prisma.aiProviderConnection.create({
      data: {
        userId,
        name: 'Inert fixture',
        baseUrl: 'https://example.invalid/v1',
        model: 'fixture-model',
      },
    });

    await users.updateSettings(userId, { aiEnabled: false });
    await expect(assertBeforeRequest()).rejects.toMatchObject({
      response: { reason: 'AI_DISABLED' },
    });
    const persisted = await chats.getChatById(userId, chat.id);
    expect(persisted.messages).toEqual([
      expect.objectContaining({ id: message.id, attachments }),
    ]);
    await expect(chats.deleteChat(otherId, chat.id)).rejects.toMatchObject({
      status: 403,
    });
    expect(await prisma.aiMessage.count({ where: { id: message.id } })).toBe(1);
    await expect(chats.deleteChat(userId, chat.id)).resolves.toEqual({
      success: true,
    });
    expect(await prisma.aiMessage.count({ where: { id: message.id } })).toBe(0);
    expect(
      await prisma.aiProviderConnection.count({ where: { id: provider.id } }),
    ).toBe(1);

    const secondChat = await chats.createChat(userId, {
      title: 'Account fixture',
    });
    await chats.addMessage(userId, secondChat.id, {
      role: 'user',
      content: 'Synthetic fixture',
      attachments,
    });
    await expect(users.deleteAccount(userId)).resolves.toMatchObject({
      message: 'Account deleted successfully',
    });
    expect(await prisma.aiChat.count({ where: { id: secondChat.id } })).toBe(0);
    expect(
      await prisma.aiMessage.count({ where: { chatId: secondChat.id } }),
    ).toBe(0);
    expect(
      await prisma.aiProviderConnection.count({ where: { id: provider.id } }),
    ).toBe(0);
  });

  it('returns the approved account conflict and preserves chat data while ledger records are retained', async () => {
    const userId = await createActor();
    const chat = await chats.createChat(userId, { title: 'Retained fixture' });
    const message = await chats.addMessage(userId, chat.id, {
      role: 'user',
      content: 'Synthetic fixture',
    });
    const now = new Date();
    const generation = await prisma.aiGeneration.create({
      data: {
        userId,
        task: 'chat',
        deadlineAt: now,
        completedAt: now,
        outcome: 'succeeded',
      },
    });
    await prisma.aiGenerationFeedback.create({
      data: { userId, generationId: generation.id, rating: 'up' },
    });

    await expect(users.deleteAccount(userId, 'en')).rejects.toMatchObject({
      status: 409,
      response: {
        message:
          'This account cannot be deleted while retained activity history is linked to it.',
      },
    });
    expect(await prisma.user.count({ where: { id: userId } })).toBe(1);
    expect(await prisma.aiMessage.count({ where: { id: message.id } })).toBe(1);
    expect(await prisma.aiGenerationFeedback.count({ where: { userId } })).toBe(
      1,
    );
  });

  it('requires retention opt-in and keeps recent and oversized chats intact', async () => {
    const userId = await createActor();
    const now = new Date('2020-01-15T00:00:00Z');
    const old = new Date('2020-01-01T00:00:00Z');
    const [expired, oversized, recent] = await Promise.all([
      prisma.aiChat.create({
        data: { userId, title: 'Expired', updatedAt: old },
      }),
      prisma.aiChat.create({
        data: { userId, title: 'Oversized', updatedAt: old },
      }),
      prisma.aiChat.create({
        data: { userId, title: 'Recent', updatedAt: now },
      }),
    ]);
    await prisma.aiMessage.createMany({
      data: [
        { chatId: expired.id, role: 'user', content: 'Expired fixture' },
        ...Array.from({ length: 1001 }, () => ({
          chatId: oversized.id,
          role: 'user',
          content: 'Oversized fixture',
        })),
      ],
    });

    const disabled = new AiRetentionService(
      prisma,
      new ConfigService({ AI_CHAT_RETENTION_ENABLED: false }),
    );
    await expect(disabled.runCleanup(now)).resolves.toMatchObject({
      status: 'disabled',
      deletedChats: 0,
    });
    expect(
      await prisma.aiMessage.count({ where: { chatId: expired.id } }),
    ).toBe(1);

    const enabled = new AiRetentionService(
      prisma,
      new ConfigService({
        AI_CHAT_RETENTION_ENABLED: true,
        AI_CHAT_RETENTION_DAYS: 7,
        AI_RETENTION_CLEANUP_INTERVAL_HOURS: 24,
        AI_RETENTION_CLEANUP_BATCH_SIZE: 10,
      }),
    );
    await expect(enabled.runCleanup(now)).resolves.toMatchObject({
      status: 'completed',
      deletedChats: 1,
      deletedMessages: 1,
    });
    expect(
      await prisma.aiMessage.count({ where: { chatId: expired.id } }),
    ).toBe(0);
    expect(
      await prisma.aiMessage.count({ where: { chatId: oversized.id } }),
    ).toBe(1001);
    expect(await prisma.aiChat.count({ where: { id: recent.id } })).toBe(1);
  });
});
