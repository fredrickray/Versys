import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFileSync } from 'fs';
import * as http2 from 'http2';
import { sign } from 'jsonwebtoken';
import type { PushMessage, PushResult } from './fcm.provider';

type ApnsDeviceRow = { token: string };

/**
 * Native APNs HTTP/2 provider (production by default).
 * Used for iOS device tokens from expo-notifications getDevicePushTokenAsync.
 */
@Injectable()
export class ApnsProvider implements OnModuleInit {
  private readonly logger = new Logger(ApnsProvider.name);
  private keyPem: string | null = null;
  private jwtCache: { token: string; expMs: number } | null = null;
  private initAttempted = false;

  constructor(private readonly config: ConfigService) {}

  onModuleInit(): void {
    this.ensureReady();
  }

  private ensureReady(): boolean {
    if (this.keyPem) return true;
    if (this.initAttempted) return Boolean(this.keyPem);
    this.initAttempted = true;

    if (!this.config.get<boolean>('apns.enabled')) {
      this.logger.log(
        'APNs disabled — iOS pushes stay mocked when no FCM path',
      );
      return false;
    }

    const keyId = this.config.get<string>('apns.keyId')?.trim();
    const teamId = this.config.get<string>('apns.teamId')?.trim();
    const bundleId = this.config.get<string>('apns.bundleId')?.trim();
    if (!keyId || !teamId || !bundleId) {
      this.logger.warn(
        'APNS_ENABLED but APNS_KEY_ID / APNS_TEAM_ID / APNS_BUNDLE_ID incomplete — mock only',
      );
      return false;
    }

    const raw = this.config.get<string>('apns.keyP8')?.trim() ?? '';
    const path = this.config.get<string>('apns.keyPath')?.trim() ?? '';
    try {
      if (raw) {
        this.keyPem = raw.replace(/\\n/g, '\n');
      } else if (path) {
        this.keyPem = readFileSync(path, 'utf8');
      } else {
        this.logger.warn(
          'APNS_ENABLED but APNS_KEY_P8 / APNS_KEY_PATH missing — mock only',
        );
        return false;
      }
      this.logger.log(
        `APNs ready (team=${teamId} key=${keyId} bundle=${bundleId} production=${this.config.get<boolean>('apns.production')})`,
      );
      return true;
    } catch (err) {
      this.logger.error(
        `APNs key load failed — mock only: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.keyPem = null;
      return false;
    }
  }

  private bearerToken(): string | null {
    if (!this.ensureReady() || !this.keyPem) return null;
    const now = Date.now();
    if (this.jwtCache && this.jwtCache.expMs > now + 60_000) {
      return this.jwtCache.token;
    }
    const keyId = this.config.getOrThrow<string>('apns.keyId').trim();
    const teamId = this.config.getOrThrow<string>('apns.teamId').trim();
    const token = sign({}, this.keyPem, {
      algorithm: 'ES256',
      keyid: keyId,
      issuer: teamId,
      expiresIn: '50m',
    });
    this.jwtCache = { token, expMs: now + 50 * 60 * 1000 };
    return token;
  }

  async sendToTokens(
    rows: ApnsDeviceRow[],
    message: PushMessage,
  ): Promise<PushResult & { deadTokens: string[] }> {
    if (!rows.length) {
      return {
        ok: false,
        mock: false,
        successCount: 0,
        failureCount: 0,
        deadTokens: [],
      };
    }

    const auth = this.bearerToken();
    if (!auth) {
      this.logger.debug(
        `mock APNs → count=${rows.length} title=${message.title}`,
      );
      return {
        ok: true,
        mock: true,
        successCount: rows.length,
        failureCount: 0,
        deadTokens: [],
      };
    }

    const bundleId = this.config.getOrThrow<string>('apns.bundleId').trim();
    const production = this.config.get<boolean>('apns.production') !== false;
    const host = production
      ? 'https://api.push.apple.com'
      : 'https://api.sandbox.push.apple.com';
    const high = !!message.highPriority || !!message.alarm;

    const data: Record<string, string> = {
      ...(message.data ?? {}),
      alarm: message.alarm ? '1' : '0',
      vibrate: message.vibrate ? '1' : '0',
      blinkingBlue: message.blinkingBlue ? '1' : '0',
    };

    const payload = JSON.stringify({
      aps: {
        alert: { title: message.title, body: message.body },
        sound: high ? 'default' : undefined,
        'content-available': 1,
      },
      ...data,
    });

    let successCount = 0;
    let failureCount = 0;
    const deadTokens: string[] = [];

    // One connection; sequential sends keep TLS/auth simple under Nest.
    const client = http2.connect(host);
    try {
      await new Promise<void>((resolve, reject) => {
        client.once('error', reject);
        client.once('connect', () => resolve());
      });

      for (const row of rows) {
        const tokenHex = row.token.replace(/\s/g, '');
        const result = await this.postNotification(
          client,
          auth,
          bundleId,
          tokenHex,
          payload,
          high,
        );
        if (result.ok) {
          successCount += 1;
        } else {
          failureCount += 1;
          if (result.dead) deadTokens.push(row.token);
          this.logger.warn(
            `APNs fail token=${tokenHex.slice(0, 12)}… status=${result.status} reason=${result.reason}`,
          );
        }
      }
    } catch (err) {
      this.logger.error(
        `APNs send failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { ok: false, mock: false, deadTokens };
    } finally {
      client.close();
    }

    return {
      ok: successCount > 0,
      mock: false,
      successCount,
      failureCount,
      deadTokens,
    };
  }

  private postNotification(
    client: http2.ClientHttp2Session,
    auth: string,
    bundleId: string,
    deviceToken: string,
    body: string,
    high: boolean,
  ): Promise<{ ok: boolean; dead: boolean; status: number; reason: string }> {
    return new Promise((resolve) => {
      const req = client.request({
        ':method': 'POST',
        ':path': `/3/device/${deviceToken}`,
        authorization: `bearer ${auth}`,
        'apns-topic': bundleId,
        'apns-push-type': 'alert',
        'apns-priority': high ? '10' : '5',
        'content-type': 'application/json',
      });

      let status = 0;
      const chunks: Buffer[] = [];
      req.on('response', (headers) => {
        status = Number(headers[':status'] ?? 0);
      });
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let reason = '';
        try {
          reason = text
            ? ((JSON.parse(text) as { reason?: string }).reason ?? text)
            : '';
        } catch {
          reason = text;
        }
        const dead =
          status === 410 ||
          reason === 'BadDeviceToken' ||
          reason === 'Unregistered';
        resolve({ ok: status === 200, dead, status, reason });
      });
      req.on('error', (err: Error) => {
        resolve({
          ok: false,
          dead: false,
          status: 0,
          reason: err.message,
        });
      });
      req.end(body);
    });
  }
}
