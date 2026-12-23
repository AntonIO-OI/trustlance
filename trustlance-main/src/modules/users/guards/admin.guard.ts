import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';

import { AuthorizedRequest } from '../../../common/interfaces';
import { UserGlobalPermissionService } from '../user-global-permissions.service';

/** Use after AuthorizedGuard, which sets `request.auth`. */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(
    private readonly userGlobalPermissionService: UserGlobalPermissionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { auth } = context.switchToHttp().getRequest<AuthorizedRequest>();

    if (!(await this.userGlobalPermissionService.isAdmin(auth.userId))) {
      throw new ForbiddenException('Admin only');
    }

    return true;
  }
}
