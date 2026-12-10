import { AuthRequiredError, PermanentIntegrationError } from '../../core/errors';
import { AuthContext } from '../../core/integration.types';
import { GOOGLE_SCOPES } from './google.shared';
import {
  buildSheetColumns, formatDateForTimezone, listDrives, listSpreadsheets, listWorksheetHeaders, listWorksheets, sheetsApp,
} from './sheets.app';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function makeAuth(token = 'access-token-fixture'): AuthContext {
  return {
    connectionId: 'conn-1',
    accountEmail: 'user@example.com',
    getAccessToken: jest.fn().mockResolvedValue(token),
  };
}

describe('sheetsApp', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('requires both Google Drive and Google Sheets OAuth scopes', () => {
    expect(sheetsApp.auth).toEqual({
      type: 'oauth2',
      provider: 'google',
      scopes: [GOOGLE_SCOPES.drive, GOOGLE_SCOPES.sheets],
    });
  });

  it('lists My Google Drive by default along with Shared Drives', async () => {
    const fetchMock = jest.fn().mockResolvedValueOnce(jsonResponse({
      drives: [{ id: 'drive-1', name: 'Team Drive' }],
    }));
    global.fetch = fetchMock;

    const result = await listDrives(makeAuth());
    expect(result).toEqual({
      drives: [
        { id: 'my_drive', name: 'My Google Drive' },
        { id: 'drive-1', name: 'Team Drive' },
      ],
    });
    expect(String(fetchMock.mock.calls[0][0])).toContain('https://www.googleapis.com/drive/v3/drives');
  });

  it('lists non-trashed spreadsheets scoped to My Drive or a Shared Drive', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(jsonResponse({
        files: [{ id: '12CvIALp77hzspv8WHTILHLJb2LMR8ta8tuVfMjDnHE', name: 'test for u' }],
        nextPageToken: 'page-2',
      }))
      .mockResolvedValueOnce(jsonResponse({
        files: [{ id: 'sharedSheet123456', name: 'Team Sheet' }],
      }));
    global.fetch = fetchMock;

    const myDrive = await listSpreadsheets(makeAuth(), { driveId: 'my_drive', search: "O'Reilly" });
    expect(myDrive).toEqual({
      spreadsheets: [{ id: '12CvIALp77hzspv8WHTILHLJb2LMR8ta8tuVfMjDnHE', name: 'test for u' }],
      nextPageToken: 'page-2',
    });
    const url1 = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url1.searchParams.get('q')).toContain("mimeType = 'application/vnd.google-apps.spreadsheet'");
    expect(url1.searchParams.get('q')).toContain('trashed = false');
    expect(url1.searchParams.get('q')).toContain("name contains 'O\\'Reilly'");
    expect(url1.searchParams.get('corpora')).toBe('user');
    expect(url1.searchParams.get('includeItemsFromAllDrives')).toBe('false');

    const shared = await listSpreadsheets(makeAuth(), { driveId: 'drive-1', pageToken: 'page-2' });
    expect(shared).toEqual({ spreadsheets: [{ id: 'sharedSheet123456', name: 'Team Sheet' }] });
    const url2 = new URL(String(fetchMock.mock.calls[1][0]));
    expect(url2.searchParams.get('corpora')).toBe('drive');
    expect(url2.searchParams.get('driveId')).toBe('drive-1');
    expect(url2.searchParams.get('includeItemsFromAllDrives')).toBe('true');
    expect(url2.searchParams.get('pageToken')).toBe('page-2');
  });

  it('lists worksheets and maps missing/forbidden spreadsheets cleanly', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(jsonResponse({
        spreadsheetId: '12CvIALp77hzspv8WHTILHLJb2LMR8ta8tuVfMjDnHE',
        properties: { title: 'test for u', timeZone: 'America/New_York' },
        sheets: [{ properties: { sheetId: 0, title: 'Sheet1' } }, { properties: { sheetId: 123, title: 'Sheet2' } }],
      }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Requested entity was not found.' } }, 404))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'The caller does not have permission' } }, 403));
    global.fetch = fetchMock;

    const result = await listWorksheets(makeAuth(), '12CvIALp77hzspv8WHTILHLJb2LMR8ta8tuVfMjDnHE');
    expect(result).toEqual({
      spreadsheetId: '12CvIALp77hzspv8WHTILHLJb2LMR8ta8tuVfMjDnHE',
      spreadsheetName: 'test for u',
      timeZone: 'America/New_York',
      worksheets: [{ name: 'Sheet1', sheetId: 0 }, { name: 'Sheet2', sheetId: 123 }],
    });

    await expect(listWorksheets(makeAuth(), '12CvIALp77hzspv8WHTILHLJb2LMR8ta8tuVfMjDnHE'))
      .rejects.toThrow('Spreadsheet not found or was deleted.');
    await expect(listWorksheets(makeAuth(), '12CvIALp77hzspv8WHTILHLJb2LMR8ta8tuVfMjDnHE'))
      .rejects.toBeInstanceOf(PermanentIntegrationError);
  });

  it('builds column descriptors safely for empty cells, duplicates, and numeric headers', () => {
    expect(buildSheetColumns(['Name', '', 'Item', 'Item', 15])).toEqual([
      { key: 'Name', name: 'Name', index: 0, columnLetter: 'A', emptyHeader: false },
      { key: '__col_1', name: 'Column B', index: 1, columnLetter: 'B', emptyHeader: true },
      { key: 'Item', name: 'Item', index: 2, columnLetter: 'C', emptyHeader: false },
      { key: 'Item (D)', name: 'Item (D)', index: 3, columnLetter: 'D', emptyHeader: false },
      { key: '15', name: '15', index: 4, columnLetter: 'E', emptyHeader: false },
    ]);
  });

  it('reads worksheet headers and handles empty or deleted worksheets safely', async () => {
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(jsonResponse({ values: [] }))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Unable to parse range: \'Missing\'!1:1' } }, 400));
    global.fetch = fetchMock;

    await expect(listWorksheetHeaders(makeAuth(), '12CvIALp77hzspv8WHTILHLJb2LMR8ta8tuVfMjDnHE', 'Sheet1'))
      .resolves.toEqual({ headers: [], columns: [], isEmpty: true });
    await expect(listWorksheetHeaders(makeAuth(), '12CvIALp77hzspv8WHTILHLJb2LMR8ta8tuVfMjDnHE', 'Missing'))
      .rejects.toThrow('Worksheet not found. It may have been renamed or deleted.');
  });

  it('appends a row preserving numbers, empty cells, and formatting dates when timezone is enabled', async () => {
    const appendAction = sheetsApp.actions.find((a) => a.key === 'append_row')!;
    const fetchMock = jest.fn()
      .mockResolvedValueOnce(jsonResponse({ properties: { timeZone: 'America/New_York' } }))
      .mockResolvedValueOnce(jsonResponse({ values: [['Name', '', 'Count', 'CreatedAt', 'Note']] }))
      .mockResolvedValueOnce(jsonResponse({
        updates: {
          updatedRange: "'Sheet1'!A5:E5",
          updatedRows: 1,
          updatedColumns: 5,
          updatedCells: 5,
          updatedData: { values: [['Ada', '', 42, '2026-12-09 23:34:52', '']] },
        },
      }));
    global.fetch = fetchMock;

    const output = await appendAction.run({
      auth: makeAuth(),
      idempotencyKey: 'run-1:step-1',
      logger: { log: jest.fn(), warn: jest.fn() },
      input: {
        driveId: 'my_drive',
        spreadsheetId: '12CvIALp77hzspv8WHTILHLJb2LMR8ta8tuVfMjDnHE',
        spreadsheetName: 'test for u',
        sheetName: 'Sheet1',
        useSpreadsheetTimezone: true,
        values: {
          Name: 'Ada',
          Count: 42,
          CreatedAt: '2026-12-10T04:34:52Z',
        },
      },
    });

    const appendCall = fetchMock.mock.calls[2];
    expect(String(appendCall[0])).toContain(':append');
    expect(JSON.parse(String((appendCall[1] as RequestInit).body))).toEqual({
      values: [['Ada', '', 42, '2026-12-09 23:34:52', '']],
    });
    expect(output).toEqual({
      spreadsheet_id: '12CvIALp77hzspv8WHTILHLJb2LMR8ta8tuVfMjDnHE',
      spreadsheet_name: 'test for u',
      sheet_name: 'Sheet1',
      updated_range: "'Sheet1'!A5:E5",
      updated_rows: 1,
      updated_columns: 5,
      updated_cells: 5,
      row_number: 5,
      values: ['Ada', '', 42, '2026-12-09 23:34:52', ''],
    });
  });

  it('leaves ISO dates unformatted when useSpreadsheetTimezone is false and refreshes expired tokens on 401', async () => {
    const appendAction = sheetsApp.actions.find((a) => a.key === 'append_row')!;
    const auth = makeAuth('stale-token');
    (auth.getAccessToken as jest.Mock).mockResolvedValueOnce('stale-token').mockResolvedValueOnce('fresh-token');

    const fetchMock = jest.fn()
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Invalid Credentials' } }, 401))
      .mockResolvedValueOnce(jsonResponse({ values: [['Date', 'Label']] }))
      .mockResolvedValueOnce(jsonResponse({ updates: { updatedRange: "'Sheet1'!A2:B2", updatedRows: 1 } }));
    global.fetch = fetchMock;

    await appendAction.run({
      auth,
      idempotencyKey: 'run-2:step-1',
      logger: { log: jest.fn(), warn: jest.fn() },
      input: {
        spreadsheetId: '12CvIALp77hzspv8WHTILHLJb2LMR8ta8tuVfMjDnHE',
        sheetName: 'Sheet1',
        useSpreadsheetTimezone: false,
        values: { Date: '2026-12-10T04:34:52Z', Label: 'Static text' },
      },
    });

    expect(auth.getAccessToken).toHaveBeenNthCalledWith(2, { forceRefresh: true });
    expect(JSON.parse(String((fetchMock.mock.calls[2][1] as RequestInit).body))).toEqual({
      values: [['2026-12-10T04:34:52Z', 'Static text']],
    });
  });

  it('throws AuthRequiredError when OAuth scopes are insufficient', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce(jsonResponse({
      error: { message: 'Request had insufficient authentication scopes.', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] },
    }, 403));

    await expect(listDrives(makeAuth())).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it('formats dates cleanly in target timezone', () => {
    expect(formatDateForTimezone(new Date('2026-12-10T04:34:52Z'), 'Asia/Kolkata')).toBe('2026-12-10 10:04:52');
  });
});
