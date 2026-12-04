import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { cert, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getMessaging, type Messaging } from 'firebase-admin/messaging';
import { DevicesService } from '../../devices/devices.service';
import { ApnsProvider } from './apns.provider';

export type PushMessage = {
  userId: string;
  title: string;
  body: string;
  data?: Record<string, string>;
  highPriority?: boolean;
  /** Client: play phone alarm + vibrate (high / unattended). */
  alarm?: boolean;
  vibrate?: boolean;
  /** Blinking blue announcement affordance. */
  blinkingBlue?: boolean;
};

export type PushResult = {
  ok: boolean;
  mock: boolean;
  successCount?: number;
  failureCount?: number;
};

@Injectable()
export class FcmProvider implements OnModuleInit {
  private readonly logger = new Logger(FcmProvider.name);
  private messaging: Messaging | null = null;
  private initAttempted = false;

  constructor(
    private readonly config: ConfigService,
    private readonly devices: DevicesService,
    private readonly apns: ApnsProvider,
  ) {}

  onModuleInit(): void {
    this.ensureClient();
  }

  private ensureClient(): Messaging | null {
    if (this.messaging) return this.messaging;
    if (this.initAttempted) return null;
    this.initAttempted = true;

    if (!this.config.get<boolean>('fcmEnabled')) {
      this.logger.log('FCM disabled — pushes stay mocked');
      return null;
    }

    const projectId = this.config.get<string>('firebase.projectId')?.trim();
    const clientEmail = this.config.get<string>('firebase.clientEmail')?.trim();
    const privateKeyRaw = this.config.get<string>('firebase.privateKey') ?? '';
    const privateKey = privateKeyRaw.replace(/\\n/g, '\n').trim();

    if (!projectId || !clientEmail || !privateKey) {
      this.logger.warn(
        'FCM_ENABLED but FIREBASE_PROJECT_ID / CLIENT_EMAIL / PRIVATE_KEY incomplete — mock only',
      );
      return null;
    }

    try {
      let app: App;
      if (getApps().length === 0) {
        app = initializeApp({
          credential: cert({
            projectId,
            clientEmail,
            privateKey,
          }),
          projectId,
        });
      } else {
        app = getApps()[0]!;
      }
      this.messaging = getMessaging(app);
      this.logger.log(`FCM Admin ready (project=${projectId})`);
      return this.messaging;
    } catch (err) {
      this.logger.error(
        `FCM Admin init failed — mock only: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  async send(message: PushMessage): Promise<PushResult> {
    const data: Record<string, string> = {
      ...(message.data ?? {}),
      alarm: message.alarm ? '1' : '0',
      vibrate: message.vibrate ? '1' : '0',
      blinkingBlue: message.blinkingBlue ? '1' : '0',
    };

    const messaging = this.ensureClient();
    const rows = await this.devices.findTokensForUser(message.userId);
    if (!rows.length) {
      this.logger.warn(
        `Push skip — no device tokens for user=${message.userId}`,
      );
      return { ok: false, mock: false, successCount: 0, failureCount: 0 };
    }

    const iosRows = rows.filter((r) => r.platform === 'ios');
    const fcmRows = rows.filter((r) => r.platform !== 'ios');
    const high = !!message.highPriority || !!message.alarm;

    let successCount = 0;
    let failureCount = 0;
    let anyMock = false;
    let anyReal = false;

    if (iosRows.length) {
      const apnsResult = await this.apns.sendToTokens(iosRows, message);
      successCount += apnsResult.successCount ?? 0;
      failureCount += apnsResult.failureCount ?? 0;
      if (apnsResult.mock) anyMock = true;
      else anyReal = true;
      if (apnsResult.deadTokens.length) {
        await this.devices.removeTokens(apnsResult.deadTokens);
      }
    }

    if (!fcmRows.length) {
      return {
        ok: successCount > 0 || (anyMock && iosRows.length > 0),
        mock: anyMock && !anyReal,
        successCount,
        failureCount,
      };
    }

    if (!messaging) {
      this.logger.debug(
        `mock FCM → user=${message.userId} android/web=${fcmRows.length} title=${message.title}`,
      );
      return {
        ok: true,
        mock: true,
        successCount: successCount + fcmRows.length,
        failureCount,
      };
    }

    const tokens = fcmRows.map((r) => r.token);

    try {
      const response = await messaging.sendEachForMulticast({
        tokens,
        notification: {
          title: message.title,
          body: message.body,
        },
        data,
        android: {
          priority: high ? 'high' : 'normal',
          notification: {
            channelId: high ? 'versys_alarm' : 'versys_default',
            sound: high ? 'default' : undefined,
            priority: high ? 'max' : 'default',
          },
        },
        apns: {
          headers: {
            'apns-priority': high ? '10' : '5',
          },
          payload: {
            aps: {
              sound: high ? 'default' : undefined,
              contentAvailable: true,
            },
          },
        },
      });

      const dead: string[] = [];
      response.responses.forEach((res, i) => {
        if (res.success) return;
        const code = res.error?.code ?? '';
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token'
        ) {
          dead.push(tokens[i]);
        } else {
          this.logger.warn(
            `FCM fail token=${tokens[i]?.slice(0, 12)}… code=${code} msg=${res.error?.message}`,
          );
        }
      });
      if (dead.length) await this.devices.removeTokens(dead);

      successCount += response.successCount;
      failureCount += response.failureCount;
      anyReal = true;

      return {
        ok: successCount > 0,
        mock: false,
        successCount,
        failureCount,
      };
    } catch (err) {
      this.logger.error(
        `FCM send failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {
        ok: successCount > 0,
        mock: anyMock && !anyReal,
        successCount,
        failureCount: failureCount + fcmRows.length,
      };
    }
  }
}
