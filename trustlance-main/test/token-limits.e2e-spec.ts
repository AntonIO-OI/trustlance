import { Test } from '@nestjs/testing';
import { ValidationPipe } from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { getConnectionToken, MongooseModule } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';

import {
  Collections,
  GlobalPermissions,
  TokenLimits,
  TokenTypes,
  TopicTypes,
} from '../src/common/enums';
import {
  closeMemoryServerConnection,
  getAuthHeaders,
  getMongoUri,
} from '../src/common/helpers';
import { SystemUserIdProvider } from '../src/common/providers';
import { CategoriesModule } from '../src/modules/categories';
import { ChatModule } from '../src/modules/chat';
import { UsersModule } from '../src/modules/users';

const DENIED_LIMITS = [
  TokenLimits.MFA_REQUIRED,
  TokenLimits.EMAIL_NOT_CONFIRMED,
  TokenLimits.USER_BANNED,
  TokenLimits.BANNED_ROOT,
  TokenLimits.READ_ONLY,
];

describe('Token limits and category permissions (e2e)', () => {
  let app: NestFastifyApplication;
  let connection: Connection;

  let systemId: string;
  let adminId: string;
  let userId: string;
  let categoryId: string;

  const request = (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    actorId: string,
    limits: TokenLimits = TokenLimits.DEFAULT,
    payload?: object,
  ) =>
    app.inject({
      method,
      url,
      headers: getAuthHeaders(actorId, TokenTypes.ACCESS, limits),
      payload,
    });

  const createUser = async (
    username: string,
    permissions: GlobalPermissions[] = [],
  ): Promise<string> => {
    const user = await connection.model(Collections.USERS).create({
      username,
      email: `${username}@example.invalid`,
      globalPermissions: { permissions },
    });
    return user._id.toString();
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRootAsync({
          useFactory: async () => ({ uri: await getMongoUri() }),
        }),
        UsersModule,
        ChatModule,
        CategoriesModule,
      ],
      providers: [
        {
          provide: APP_PIPE,
          useValue: new ValidationPipe({ whitelist: true }),
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication<NestFastifyApplication>(
      new FastifyAdapter(),
    );
    await app.init();
    connection = app.get<Connection>(getConnectionToken());
    systemId = app
      .get<SystemUserIdProvider>(SystemUserIdProvider)
      .systemUserId.toString();

    adminId = await createUser('admin', Object.values(GlobalPermissions));
    userId = await createUser('user');

    const root = await request('GET', '/categories', systemId);
    const rootCategory = JSON.parse(root.payload).category;
    const created = await request(
      'POST',
      '/categories',
      systemId,
      TokenLimits.DEFAULT,
      {
        title: 'category',
        parentLocation: rootCategory.location,
        allowedTopicTypes: [TopicTypes.DISCUSSION],
        permissions: {
          categoriesGranted: [],
          categoriesRevoked: [],
          topicsGranted: [],
          topicsRevoked: [],
        },
      },
    );
    expect(created.statusCode).toBe(201);

    const updated = await request('GET', '/categories', systemId);
    categoryId = JSON.parse(updated.payload).nestedCategories[0].id;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await closeMemoryServerConnection();
  });

  it('only lets a permitted user pin, unpin and restore a category', async () => {
    const url = `/categories/${categoryId}`;
    const restore = { restoreInner: false };
    const limits = TokenLimits.DEFAULT;

    expect((await request('PUT', `${url}/pin`, userId)).statusCode).toBe(403);
    expect((await request('PUT', `${url}/pin`, systemId)).statusCode).toBe(204);

    expect((await request('PUT', `${url}/unpin`, userId)).statusCode).toBe(403);
    expect((await request('PUT', `${url}/unpin`, systemId)).statusCode).toBe(
      204,
    );

    // Mark it deleted directly: this test covers only the permission check.
    await connection
      .model(Collections.CATEGORIES)
      .updateOne({ _id: categoryId }, { $set: { isDeleted: true } });
    expect(
      (await request('POST', `${url}/restore`, userId, limits, restore))
        .statusCode,
    ).toBe(403);
    expect(
      (await request('POST', `${url}/restore`, systemId, limits, restore))
        .statusCode,
    ).not.toBe(403);

    await connection
      .model(Collections.CATEGORIES)
      .updateOne({ _id: categoryId }, { $set: { isDeleted: false } });
  });

  describe.each(DENIED_LIMITS)('%s token', (limits) => {
    it('cannot change global permissions', async () => {
      const targetId = await createUser(`target-${limits}`);
      const url = `/u/${targetId}/p/g`;
      const set = await request('POST', url, adminId, limits, {
        permissions: [GlobalPermissions.BAN],
      });
      const revoke = await request('DELETE', url, adminId, limits);
      const target = await connection
        .model(Collections.USERS)
        .findById(targetId);

      expect(set.statusCode).toBe(403);
      expect(revoke.statusCode).toBe(403);
      expect(revoke.payload).toContain('token limits');
      expect(target!.globalPermissions.permissions).toHaveLength(0);
    });

    it('cannot change category permissions', async () => {
      const url = `/u/${userId}/p/c/${categoryId}`;
      const set = await request('POST', url, systemId, limits, {
        categoriesGranted: [],
        categoriesRevoked: [],
        topicsGranted: [],
        topicsRevoked: [],
      });
      const revoke = await request('DELETE', url, systemId, limits);

      expect(set.payload).toContain('token limits');
      expect(revoke.payload).toContain('token limits');
    });

    it('cannot use the chat', async () => {
      const send = await request('POST', `/chat/${adminId}`, userId, limits, {
        message: 'hello',
      });
      const wsToken = await request('GET', '/chat/ws-token', userId, limits);

      expect(send.statusCode).toBe(403);
      expect(wsToken.statusCode).toBe(403);
    });

    it.each([
      ['bio', { bio: 'x' }],
      ['location', { location: 'x' }],
      ['industry', { industry: 'x' }],
      ['eth-address', { ethAddress: `0x${'1'.repeat(40)}` }],
    ])('cannot update %s', async (field, payload) => {
      const res = await request(
        'PUT',
        `/u/me/${field}`,
        userId,
        limits,
        payload,
      );

      expect(res.statusCode).toBe(403);
    });
  });

  it('keeps these actions available to a DEFAULT token', async () => {
    const targetId = await createUser('target-default');
    const limits = TokenLimits.DEFAULT;
    const ethAddress = `0x${'2'.repeat(40)}`;

    const set = await request('POST', `/u/${targetId}/p/g`, adminId, limits, {
      permissions: [GlobalPermissions.BAN],
    });
    const send = await request('POST', `/chat/${adminId}`, userId, limits, {
      message: 'hello',
    });
    const wallet = await request('PUT', '/u/me/eth-address', userId, limits, {
      ethAddress,
    });
    const user = await connection
      .model(Collections.USERS)
      .findById(new Types.ObjectId(userId));

    expect(set.statusCode).toBe(201);
    expect(send.statusCode).toBe(201);
    expect(wallet.statusCode).toBe(204);
    expect(user!.ethAddress).toBe(ethAddress);
  });

  it('lets a banned user read their own permissions', async () => {
    const res = await request(
      'GET',
      `/u/${userId}/p/g`,
      userId,
      TokenLimits.USER_BANNED,
    );

    expect(res.statusCode).toBe(200);
  });
});
