import { applyDecorators, CanActivate, ExecutionContext, Injectable, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ApiSecurity } from '@nestjs/swagger';

/** Checks the x-api-key header. Without API_KEY in .env every request is allowed. */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const key = process.env.API_KEY;
    if (!key || context.switchToHttp().getRequest().headers['x-api-key'] === key) return true;
    throw new UnauthorizedException('Missing or wrong x-api-key header');
  }
}

/** For every endpoint that stores data or can move the pump. */
export const NeedsApiKey = () => applyDecorators(UseGuards(ApiKeyGuard), ApiSecurity('api-key'));
