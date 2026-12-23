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
} from '../src/common/enums';
import {
  closeMemoryServerConnection,
  getAuthHeaders,
  getMongoUri,
} from '../src/common/helpers';
import { ReportsModule } from '../src/modules/reports';
import { TasksModule } from '../src/modules/tasks';
import { TaskStatus } from '../src/modules/tasks/schemas/task.schema';

describe('Admin-only access (e2e)', () => {
  let app: NestFastifyApplication;
  let connection: Connection;

  let adminId: string;
  let authorId: string;
  let performerId: string;
  let strangerId: string;

  const createUser = async (
    username: string,
    permissions: GlobalPermissions[] = [],
    flags: { isBanned?: boolean; isDeleted?: boolean } = {},
  ): Promise<string> => {
    const user = await connection.model(Collections.USERS).create({
      username,
      email: `${username}@example.invalid`,
      globalPermissions: { permissions },
      ...flags,
    });
    return user._id.toString();
  };

  const createTask = async (status: TaskStatus): Promise<string> => {
    const task = await connection.model(Collections.TASKS).create({
      categoryId: new Types.ObjectId(),
      authorId: new Types.ObjectId(authorId),
      performerId:
        status === TaskStatus.SEARCHING
          ? null
          : new Types.ObjectId(performerId),
      title: 'Task',
      content: 'Task content',
      dueDate: new Date('2030-01-01'),
      price: 1,
      status,
    });
    return task._id.toString();
  };

  const createReport = async (): Promise<string> => {
    const report = await connection.model(Collections.REPORTS).create({
      taskId: new Types.ObjectId(await createTask(TaskStatus.SEARCHING)),
      reporterId: new Types.ObjectId(strangerId),
      reason: 'Suspicious task',
    });
    return report._id.toString();
  };

  const request = (
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    userId: string,
    limits: TokenLimits,
    payload?: object,
  ) =>
    app.inject({
      method,
      url,
      headers: getAuthHeaders(userId, TokenTypes.ACCESS, limits),
      payload,
    });

  const taskStatus = async (id: string): Promise<string> =>
    (await connection.model(Collections.TASKS).findById(id))!.status;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRootAsync({
          useFactory: async () => ({ uri: await getMongoUri() }),
        }),
        TasksModule,
        ReportsModule,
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

    adminId = await createUser('admin', [GlobalPermissions.BAN]);
    authorId = await createUser('author');
    performerId = await createUser('performer');
    strangerId = await createUser('stranger');
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await closeMemoryServerConnection();
  });

  // ROOT is a re-verified session that any user can obtain, not an admin role.
  describe.each([TokenLimits.DEFAULT, TokenLimits.ROOT])(
    'user without global permissions, %s token',
    (limits) => {
      it('cannot resolve a dispute', async () => {
        const id = await createTask(TaskStatus.DISPUTED);
        const res = await request(
          'POST',
          `/tasks/${id}/resolve-dispute`,
          performerId,
          limits,
          { favorFreelancer: true },
        );

        expect(res.statusCode).toBe(403);
        expect(await taskStatus(id)).toBe(TaskStatus.DISPUTED);
      });

      it('cannot discard a freelancer', async () => {
        const id = await createTask(TaskStatus.IN_PROGRESS);
        const res = await request(
          'POST',
          `/tasks/${id}/discard-freelancer`,
          strangerId,
          limits,
        );

        expect(res.statusCode).toBe(403);
        expect(await taskStatus(id)).toBe(TaskStatus.IN_PROGRESS);
      });

      it("cannot delete another user's task", async () => {
        const id = await createTask(TaskStatus.SEARCHING);
        const res = await request('DELETE', `/tasks/${id}`, strangerId, limits);

        expect(res.statusCode).toBe(403);
      });

      it("cannot raise a dispute on another user's task", async () => {
        const id = await createTask(TaskStatus.IN_PROGRESS);
        const res = await request(
          'POST',
          `/tasks/${id}/raise-dispute`,
          strangerId,
          limits,
          {},
        );

        expect(res.statusCode).toBe(403);
        expect(await taskStatus(id)).toBe(TaskStatus.IN_PROGRESS);
      });

      it('cannot list reports', async () => {
        const res = await request('GET', '/reports', strangerId, limits);

        expect(res.statusCode).toBe(403);
      });

      it('cannot change a report status', async () => {
        const id = await createReport();
        const res = await request(
          'PUT',
          `/reports/${id}/status`,
          strangerId,
          limits,
          { status: 'dismissed' },
        );

        expect(res.statusCode).toBe(403);
      });
    },
  );

  describe('admin with a DEFAULT token', () => {
    const limits = TokenLimits.DEFAULT;

    it('resolves a dispute', async () => {
      const id = await createTask(TaskStatus.DISPUTED);
      const res = await request(
        'POST',
        `/tasks/${id}/resolve-dispute`,
        adminId,
        limits,
        { favorFreelancer: true },
      );

      expect(res.statusCode).toBe(201);
      expect(await taskStatus(id)).toBe(TaskStatus.COMPLETED);
    });

    it('discards a freelancer', async () => {
      const id = await createTask(TaskStatus.IN_PROGRESS);
      const res = await request(
        'POST',
        `/tasks/${id}/discard-freelancer`,
        adminId,
        limits,
      );

      expect(res.statusCode).toBe(201);
      expect(await taskStatus(id)).toBe(TaskStatus.SEARCHING);
    });

    it("deletes another user's task", async () => {
      const id = await createTask(TaskStatus.SEARCHING);
      const res = await request('DELETE', `/tasks/${id}`, adminId, limits);

      expect(res.statusCode).toBe(204);
    });

    it("raises a dispute on another user's task", async () => {
      const id = await createTask(TaskStatus.IN_PROGRESS);
      const res = await request(
        'POST',
        `/tasks/${id}/raise-dispute`,
        adminId,
        limits,
        {},
      );

      expect(res.statusCode).toBe(201);
      expect(await taskStatus(id)).toBe(TaskStatus.DISPUTED);
    });

    it('lists reports and changes their status', async () => {
      const id = await createReport();
      const list = await request('GET', '/reports', adminId, limits);
      const update = await request(
        'PUT',
        `/reports/${id}/status`,
        adminId,
        limits,
        { status: 'resolved' },
      );

      expect(list.statusCode).toBe(200);
      expect(update.statusCode).toBe(200);
    });
  });

  it.each([{ isBanned: true }, { isDeleted: true }])(
    'denies admin access to an admin with %j',
    async (flags) => {
      const id = await createUser(
        `former-admin-${Object.keys(flags)[0]}`,
        [GlobalPermissions.BAN],
        flags,
      );
      const res = await request('GET', '/reports', id, TokenLimits.DEFAULT);

      expect(res.statusCode).toBe(403);
    },
  );

  it('lets the task parties raise a dispute', async () => {
    const id = await createTask(TaskStatus.IN_PROGRESS);
    const res = await request(
      'POST',
      `/tasks/${id}/raise-dispute`,
      performerId,
      TokenLimits.DEFAULT,
      {},
    );

    expect(res.statusCode).toBe(201);
    expect(await taskStatus(id)).toBe(TaskStatus.DISPUTED);
  });
});
