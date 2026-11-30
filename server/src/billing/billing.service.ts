import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { getBillingPlan, paidBillingPlans } from './billing-plans';
import type { CreateCheckoutDto } from './dto/create-checkout.dto';
import {
  createCheckoutRequest,
  type PaymentProvider,
  type PaymentProviderName,
} from './providers/payment-provider';

export const PAYMENT_PROVIDER_ADAPTERS = Symbol('PAYMENT_PROVIDER_ADAPTERS');

const DAY_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class BillingService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(PAYMENT_PROVIDER_ADAPTERS)
    private readonly providers: PaymentProvider[],
  ) {}

  getPlans() {
    return [
      {
        code: 'free',
        name: 'Data Explorer Free',
        amountVnd: 0,
        displayAmountUsd: '$0',
        durationDays: 0,
      },
      ...['pro_monthly', 'pro_yearly'].map(getBillingPlan),
    ];
  }

  getCheckoutOptions() {
    const providers = this.providers
      .filter((provider) => provider.isCheckoutConfigured())
      .map((provider) => provider.name);
    return paidBillingPlans.map(({ code }) => ({ planCode: code, providers }));
  }

  async createCheckout(userId: string, dto: CreateCheckoutDto) {
    const provider = this.getProvider(dto.provider);
    const plan = getBillingPlan(dto.planCode);
    if (!provider.isCheckoutConfigured()) {
      throw new ServiceUnavailableException(
        'This payment method is currently unavailable.',
      );
    }
    const providerOrderId = this.createProviderOrderId(provider.name);

    const payment = await this.prisma.payment.create({
      data: {
        userId,
        provider: provider.name,
        planCode: plan.code,
        amountVnd: plan.amountVnd,
        displayAmountUsd: plan.displayAmountUsd,
        status: 'pending',
        providerOrderId,
      },
    });

    const checkout = await provider.createCheckout(
      createCheckoutRequest(payment.id, providerOrderId, userId, plan),
    );

    await this.prisma.payment.update({
      where: { id: payment.id },
      data: {
        providerOrderId: checkout.providerOrderId,
        checkoutUrl: checkout.checkoutUrl,
        providerRequestId: checkout.providerRequestId,
        rawPayload: this.toJson(checkout.rawResponse),
      },
    });

    return {
      paymentId: payment.id,
      provider: provider.name,
      providerOrderId: checkout.providerOrderId,
      checkoutUrl: checkout.checkoutUrl,
    };
  }

  async getPaymentStatus(userId: string, paymentId: string) {
    const payment = await this.prisma.payment.findUnique({
      where: { id: paymentId },
      include: { user: true },
    });

    if (!payment || payment.userId !== userId) {
      throw new NotFoundException('Payment not found');
    }

    const subscription = await this.prisma.billingSubscription.findUnique({
      where: { userId },
    });

    return {
      payment: this.toPaymentResponse(payment),
      subscription,
      user: this.toBillingUser(payment.user),
    };
  }

  async listHistory(userId: string) {
    const payments = await this.prisma.payment.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 12,
    });

    return payments.map((payment) => this.toPaymentResponse(payment));
  }

  async handleProviderWebhook(
    providerName: PaymentProviderName,
    payload: unknown,
  ) {
    const provider = this.getProvider(providerName);
    const verified = await provider.verifyWebhook(payload);

    if (!verified.isValid || !verified.providerOrderId) {
      throw new BadRequestException('Invalid payment notification signature');
    }

    const payment = await this.prisma.payment.findUnique({
      where: { providerOrderId: verified.providerOrderId },
    });

    if (!payment) {
      throw new NotFoundException('Payment not found');
    }

    if (payment.provider !== provider.name) {
      throw new BadRequestException('Payment provider does not match checkout');
    }

    if (verified.amountVnd !== payment.amountVnd) {
      throw new BadRequestException('Payment amount does not match checkout');
    }

    if (payment.status === 'paid') {
      return { paymentId: payment.id, status: 'paid', idempotent: true };
    }

    let plan;
    try {
      plan = getBillingPlan(payment.planCode);
    } catch {
      throw new BadRequestException('Invalid plan code in payment record');
    }
    const failedStatus = verified.status === 'failed' ? 'failed' : 'pending';

    if (verified.status !== 'paid') {
      await this.prisma.payment.updateMany({
        where: { id: payment.id, status: { not: 'paid' } },
        data: {
          status: failedStatus,
          providerTransactionId: verified.providerTransactionId,
          rawPayload: this.toJson(verified.rawPayload),
        },
      });
      return { paymentId: payment.id, status: failedStatus };
    }

    const now = verified.paidAt ?? new Date();
    const activation = await this.prisma.$transaction(async (tx) => {
      // The user exists before the first subscription; serialize every credit for that user.
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${payment.userId} FOR UPDATE`;
      const claimed = await tx.payment.updateMany({
        where: { id: payment.id, status: { not: 'paid' } },
        data: {
          status: 'paid',
          providerTransactionId: verified.providerTransactionId,
          paidAt: now,
          rawPayload: this.toJson(verified.rawPayload),
        },
      });

      if (claimed.count === 0) {
        return { idempotent: true as const };
      }

      const currentSubscription = await tx.billingSubscription.findUnique({
        where: { userId: payment.userId },
      });
      const startsAt =
        currentSubscription?.expiresAt && currentSubscription.expiresAt > now
          ? currentSubscription.expiresAt
          : now;
      const nextExpiresAt = new Date(
        startsAt.getTime() + plan.durationDays * DAY_MS,
      );

      await tx.billingSubscription.upsert({
        where: { userId: payment.userId },
        create: {
          userId: payment.userId,
          planCode: plan.code,
          status: 'active',
          provider: provider.name,
          startsAt,
          expiresAt: nextExpiresAt,
          lastPaymentId: payment.id,
        },
        update: {
          planCode: plan.code,
          status: 'active',
          provider: provider.name,
          startsAt,
          expiresAt: nextExpiresAt,
          lastPaymentId: payment.id,
        },
      });

      await tx.user.update({
        where: { id: payment.userId },
        data: {
          plan: 'pro',
          billingDate: nextExpiresAt,
          paymentMethod: provider.displayName,
          planExpiresAt: nextExpiresAt,
          subscriptionStatus: 'active',
          paymentProvider: provider.displayName,
        },
        select: {
          id: true,
          plan: true,
          billingDate: true,
          paymentMethod: true,
          planExpiresAt: true,
          subscriptionStatus: true,
          paymentProvider: true,
        },
      });

      return { idempotent: false as const, expiresAt: nextExpiresAt };
    });

    if (activation.idempotent) {
      return { paymentId: payment.id, status: 'paid', idempotent: true };
    }

    return {
      paymentId: payment.id,
      status: 'paid',
      planCode: plan.code,
      expiresAt: activation.expiresAt,
    };
  }

  private getProvider(name: PaymentProviderName) {
    const provider = this.providers.find((item) => item.name === name);
    if (!provider) {
      throw new BadRequestException('Unsupported payment provider');
    }
    return provider;
  }

  private createProviderOrderId(provider: PaymentProviderName) {
    const suffix = randomBytes(8).toString('hex');
    return `de_${provider}_${Date.now()}_${suffix}`;
  }

  private toPaymentResponse(payment: any) {
    return {
      id: payment.id,
      provider: payment.provider,
      planCode: payment.planCode,
      amountVnd: payment.amountVnd,
      displayAmountUsd: payment.displayAmountUsd,
      status: payment.status,
      checkoutUrl: payment.checkoutUrl,
      paidAt: payment.paidAt,
      createdAt: payment.createdAt,
    };
  }

  private toBillingUser(user: any) {
    return {
      id: user.id,
      email: user.email,
      plan: user.plan,
      billingDate: user.billingDate,
      paymentMethod: user.paymentMethod,
      planExpiresAt: user.planExpiresAt,
      subscriptionStatus: user.subscriptionStatus,
      paymentProvider: user.paymentProvider,
    };
  }

  private toJson(value: unknown) {
    return value === undefined ? undefined : (value as any);
  }
}
