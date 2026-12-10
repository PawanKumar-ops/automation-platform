import { ConflictException } from '@nestjs/common';
import { AuthRequiredError } from '../engine/core/errors';
import { IntegrationsController } from './integrations.controller';

describe('IntegrationsController (Google Sheets)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('authenticates each Google Sheets lookup against the requesting user and connectionId', async () => {
    const getAppAuth = jest.fn().mockResolvedValue({
      connectionId: '507f1f77bcf86cd799439012',
      accountEmail: 'user-a@example.com',
      getAccessToken: jest.fn().mockResolvedValue('token-a'),
    });
    const controller = new IntegrationsController({} as never, { getAppAuth } as never);
    global.fetch = jest.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      files: [{ id: '12CvIALp77hzspv8WHTILHLJb2LMR8ta8tuVfMjDnHE', name: 'test for u' }],
    }), { status: 200 }));

    const result = await controller.sheetsSpreadsheets(
      { userId: 'user-a', email: 'user-a@example.com' },
      { connectionId: '507f1f77bcf86cd799439012', input: { driveId: 'my_drive' } },
    );

    expect(getAppAuth).toHaveBeenCalledWith('user-a', 'google_sheets', '507f1f77bcf86cd799439012');
    expect(result).toEqual({
      spreadsheets: [{ id: '12CvIALp77hzspv8WHTILHLJb2LMR8ta8tuVfMjDnHE', name: 'test for u' }],
    });
  });

  it('surfaces AuthRequiredError as 409 AUTH_REQUIRED when connection lacks scopes or ownership fails', async () => {
    const getAppAuth = jest.fn().mockRejectedValue(
      new AuthRequiredError('user@example.com has not granted the permissions this app needs. Reconnect it for this app.'),
    );
    const controller = new IntegrationsController({} as never, { getAppAuth } as never);

    await expect(controller.sheetsDrives(
      { userId: 'user-b', email: 'user-b@example.com' },
      { connectionId: '507f1f77bcf86cd799439012' },
    )).rejects.toBeInstanceOf(ConflictException);
  });
});
