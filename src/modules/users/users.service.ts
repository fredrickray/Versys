import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'crypto';
import { DataSource, Repository } from 'typeorm';
import { STAFF_GEO_KEY } from '../../common/constants/location';
import { AuditAction, StaffCategory, UserCategory } from '../../common/enums';
import { RedisService } from '../../redis/redis.service';
import { AuditService } from '../audit/audit.service';
import { DevicesService } from '../devices/devices.service';
import { UserEntity } from './entities/user.entity';

export type UserProfile = {
  id: string;
  phoneE164: string;
  fullName: string | null;
  userCategory: UserCategory;
  staffCategory: StaffCategory | null;
  isDispatcher: boolean;
  isActive: boolean;
};

function toProfile(u: UserEntity): UserProfile {
  return {
    id: u.id,
    phoneE164: u.phoneE164,
    fullName: u.fullName,
    userCategory: u.userCategory,
    staffCategory: u.staffCategory,
    isDispatcher: u.isDispatcher,
    isActive: u.isActive,
  };
}

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(UserEntity)
    private readonly users: Repository<UserEntity>,
    private readonly devices: DevicesService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
  ) {}

  findById(id: string): Promise<UserEntity | null> {
    return this.users.findOne({ where: { id, isActive: true } });
  }

  async getProfile(id: string): Promise<UserProfile | null> {
    const user = await this.findById(id);
    return user ? toProfile(user) : null;
  }

  async updateProfile(
    id: string,
    patch: { fullName?: string },
  ): Promise<UserProfile | null> {
    const user = await this.findById(id);
    if (!user) return null;
    if (patch.fullName !== undefined) {
      user.fullName = patch.fullName.trim();
    }
    return toProfile(await this.users.save(user));
  }

  findByPhone(phoneE164: string): Promise<UserEntity | null> {
    return this.users.findOne({ where: { phoneE164, isActive: true } });
  }

  async findOrCreateByPhone(phoneE164: string): Promise<UserEntity> {
    const existing = await this.findByPhone(phoneE164);
    if (existing) return existing;
    const user = this.users.create({
      phoneE164,
      userCategory: UserCategory.GENERAL,
      isDispatcher: false,
      isActive: true,
    });
    return this.users.save(user);
  }

  async touchLastSeen(userId: string): Promise<void> {
    await this.users.update({ id: userId }, { lastSeenAt: new Date() });
  }

  findActiveByStaffRoles(roleKeys: string[]): Promise<UserEntity[]> {
    if (!roleKeys.length) return Promise.resolve([]);
    return this.users
      .createQueryBuilder('u')
      .where('u.is_active = true')
      .andWhere('u.staff_role_key IN (:...roleKeys)', { roleKeys })
      .getMany();
  }

  findActiveDispatchers(): Promise<UserEntity[]> {
    return this.users.find({ where: { isDispatcher: true, isActive: true } });
  }

  /** Staff with a category — for dispatcher assignment pickers. */
  listAssignableStaff(): Promise<UserEntity[]> {
    return this.users
      .createQueryBuilder('u')
      .where('u.is_active = true')
      .andWhere('u.staff_category IS NOT NULL')
      .orderBy('u.staff_category', 'ASC')
      .addOrderBy('u.full_name', 'ASC')
      .getMany();
  }

  /**
   * Apple Guideline 5.1.1 — soft-delete + scrub PII. Historical ops rows kept.
   */
  async deleteAccount(userId: string): Promise<{ deleted: true }> {
    const user = await this.findById(userId);
    if (!user) {
      return { deleted: true };
    }

    const phoneE164 = user.phoneE164;
    await this.devices.removeAllForUser(userId);

    try {
      await this.redis.client.zrem(STAFF_GEO_KEY, userId);
      await this.redis.client.del(`loc:meta:${userId}`);
      await this.redis.client.del(`otp:${phoneE164}`);
      await this.redis.client.del(`otp:throttle:${phoneE164}`);
    } catch {
      /* best-effort Redis cleanup */
    }

    await this.dataSource.query(
      `DELETE FROM location_pings WHERE user_id = $1`,
      [userId],
    );
    await this.dataSource.query(
      `DELETE FROM notification_attempts WHERE user_id = $1`,
      [userId],
    );
    await this.dataSource.query(
      `UPDATE incidents SET reporter_phone_e164 = NULL, reporter_user_id = NULL
       WHERE reporter_user_id = $1`,
      [userId],
    );

    user.isActive = false;
    user.fullName = null;
    // varchar(32) — keep scrubbed id short and unique
    user.phoneE164 = `d${randomBytes(14).toString('hex')}`;
    user.staffRoleKey = null;
    user.staffCategory = null;
    user.isDispatcher = false;
    user.userCategory = UserCategory.GENERAL;
    await this.users.save(user);

    await this.audit.append({
      action: AuditAction.AUTH_ACCOUNT_DELETED,
      actorUserId: userId,
      metadata: { formerPhoneE164: phoneE164 },
    });

    return { deleted: true };
  }
}
