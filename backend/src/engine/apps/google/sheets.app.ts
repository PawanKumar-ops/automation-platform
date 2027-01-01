import { AppDefinition, AuthContext, StepContext } from '../../core/integration.types';
import { authorizedRequest } from '../../core/http';
import { PermanentIntegrationError } from '../../core/errors';
import { createHash } from 'node:crypto';
import { driveQueryLiteral, extractGoogleId, GOOGLE_PROVIDER, GOOGLE_SCOPES } from './google.shared';

const API = 'https://sheets.googleapis.com/v4/spreadsheets';
const DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
const DRIVE_DRIVES_API = 'https://www.googleapis.com/drive/v3/drives';
const SPREADSHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const MY_DRIVE_ID = 'my_drive';
const MY_DRIVE_NAME = 'My Google Drive';
const WINDOW = 50;

export interface SheetDrive {
  id: string;
  name: string;
}

export interface SheetSpreadsheet {
  id: string;
  name: string;
}

export interface SheetWorksheet {
  name: string;
  sheetId: number;
}

export interface SheetColumn {
  key: string;
  name: string;
  index: number;
  columnLetter: string;
  emptyHeader: boolean;
}

const driveField = {
  key: 'driveId',
  label: 'Drive',
  type: 'select' as const,
  default: MY_DRIVE_ID,
  dynamicOptions: 'drives',
  helpText: 'Defaults to My Google Drive. Shared Drives appear when supported by your account.',
};

const spreadsheetSelectField = {
  key: 'spreadsheetId',
  label: 'Spreadsheet',
  type: 'select' as const,
  required: true,
  dynamicOptions: 'spreadsheets',
  helpText: 'Choose a spreadsheet from the connected Google account.',
};

const spreadsheetField = {
  key: 'spreadsheetId',
  label: 'Spreadsheet',
  type: 'string' as const,
  required: true,
  helpText: 'Paste the spreadsheet URL or id.',
};

const sheetField = {
  key: 'sheetName',
  label: 'Worksheet',
  type: 'select' as const,
  required: true,
  dynamicOptions: 'worksheets',
  helpText: 'Choose the worksheet tab inside the selected spreadsheet.',
};

/** Converts a 0-based column index to an A1 column letter (0 -> A, 26 -> AA). */
export function toColumnLetter(index: number): string {
  let value = index + 1;
  let result = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    value = Math.floor((value - 1) / 26);
  }
  return result || 'A';
}

/** Builds unique, position-preserving column descriptors from row 1 cells. */
export function buildSheetColumns(headerRow: unknown[]): SheetColumn[] {
  const seen = new Map<string, number>();
  return headerRow.map((cell, index) => {
    const columnLetter = toColumnLetter(index);
    const trimmed = cell === undefined || cell === null ? '' : String(cell).trim();
    if (!trimmed) {
      return {
        key: `__col_${index}`,
        name: `Column ${columnLetter}`,
        index,
        columnLetter,
        emptyHeader: true,
      };
    }
    const count = (seen.get(trimmed) ?? 0) + 1;
    seen.set(trimmed, count);
    const disambiguated = count > 1 ? `${trimmed} (${columnLetter})` : trimmed;
    return {
      key: disambiguated,
      name: disambiguated,
      index,
      columnLetter,
      emptyHeader: false,
    };
  });
}

function range(sheetName: unknown, cells = ''): string {
  const name = String(sheetName ?? '').trim();
  if (!name) throw new PermanentIntegrationError('Worksheet is required', undefined, 'pre_dispatch');
  return encodeURIComponent(`'${name.replace(/'/g, "''")}'${cells ? `!${cells}` : ''}`);
}

function mapSheetsError(error: unknown, contextLabel: 'spreadsheet' | 'worksheet'): never {
  if (error instanceof PermanentIntegrationError) {
    if (/\b404\b|Requested entity was not found/i.test(error.message)) {
      throw new PermanentIntegrationError(
        contextLabel === 'spreadsheet'
          ? 'Spreadsheet not found or was deleted.'
          : 'Spreadsheet or worksheet not found.',
        undefined,
        error.executionCertainty,
      );
    }
    if (/\b400\b.*Unable to parse range/i.test(error.message)) {
      throw new PermanentIntegrationError('Worksheet not found. It may have been renamed or deleted.', undefined, error.executionCertainty);
    }
    if (/\b403\b/i.test(error.message)) {
      throw new PermanentIntegrationError(`You do not have permission to access this ${contextLabel}.`, undefined, error.executionCertainty);
    }
  }
  throw error;
}

async function readValues(auth: AuthContext, spreadsheetIdRaw: unknown, sheetName: unknown, cells = 'A1:ZZ'): Promise<string[][]> {
  const id = extractGoogleId(spreadsheetIdRaw, 'Spreadsheet');
  try {
    const result = await authorizedRequest<{ values?: string[][] }>(auth, `${API}/${id}/values/${range(sheetName, cells)}`, {
      query: { majorDimension: 'ROWS', valueRenderOption: 'FORMATTED_VALUE' },
    });
    return result.values ?? [];
  } catch (error) {
    mapSheetsError(error, 'worksheet');
  }
}

async function readSpreadsheetMetadata(auth: AuthContext, spreadsheetIdRaw: unknown) {
  const id = extractGoogleId(spreadsheetIdRaw, 'Spreadsheet');
  try {
    return await authorizedRequest<{
      spreadsheetId?: string;
      properties?: { title?: string; timeZone?: string };
      sheets?: { properties: { sheetId: number; title: string; index?: number } }[];
    }>(auth, `${API}/${id}`, {
      query: { fields: 'spreadsheetId,properties(title,timeZone),sheets.properties(sheetId,title,index)' },
    });
  } catch (error) {
    mapSheetsError(error, 'spreadsheet');
  }
}

/** Lists "My Google Drive" plus any Shared Drives accessible to the connected account. */
export async function listDrives(auth: AuthContext): Promise<{ drives: SheetDrive[] }> {
  const drives: SheetDrive[] = [{ id: MY_DRIVE_ID, name: MY_DRIVE_NAME }];
  let pageToken: string | undefined;
  for (let page = 0; page < 5; page += 1) {
    const result = await authorizedRequest<{ drives?: { id: string; name: string }[]; nextPageToken?: string }>(
      auth,
      DRIVE_DRIVES_API,
      {
        query: {
          pageSize: 100,
          fields: 'drives(id,name),nextPageToken',
          ...(pageToken ? { pageToken } : {}),
        },
      },
    );
    for (const drive of result.drives ?? []) {
      if (drive.id && drive.name) drives.push({ id: drive.id, name: drive.name });
    }
    pageToken = result.nextPageToken;
    if (!pageToken) break;
  }
  return { drives };
}

/** Lists non-trashed Google Spreadsheets accessible to the connected account and selected drive. */
export async function listSpreadsheets(
  auth: AuthContext,
  options: { driveId?: string; pageToken?: string; search?: string; pageSize?: number } = {},
): Promise<{ spreadsheets: SheetSpreadsheet[]; nextPageToken?: string }> {
  const clauses = [`mimeType = '${SPREADSHEET_MIME}'`, 'trashed = false'];
  const search = options.search?.trim();
  if (search) clauses.push(`name contains ${driveQueryLiteral(search)}`);
  const driveId = options.driveId?.trim();
  const isSharedDrive = Boolean(driveId && driveId !== MY_DRIVE_ID);

  const result = await authorizedRequest<{ files?: { id: string; name: string }[]; nextPageToken?: string }>(
    auth,
    DRIVE_FILES_API,
    {
      query: {
        q: clauses.join(' and '),
        orderBy: 'modifiedTime desc,name',
        pageSize: Math.min(Math.max(options.pageSize ?? 50, 1), 100),
        fields: 'files(id,name),nextPageToken',
        supportsAllDrives: true,
        includeItemsFromAllDrives: isSharedDrive,
        corpora: isSharedDrive ? 'drive' : 'user',
        ...(isSharedDrive ? { driveId } : {}),
        ...(options.pageToken ? { pageToken: options.pageToken } : {}),
      },
    },
  );

  return {
    spreadsheets: (result.files ?? []).map((file) => ({ id: file.id, name: file.name })),
    ...(result.nextPageToken ? { nextPageToken: result.nextPageToken } : {}),
  };
}

/** Lists worksheets for a spreadsheet along with its title and configured timezone. */
export async function listWorksheets(
  auth: AuthContext,
  spreadsheetIdRaw: unknown,
): Promise<{ spreadsheetId: string; spreadsheetName: string; timeZone: string; worksheets: SheetWorksheet[] }> {
  const id = extractGoogleId(spreadsheetIdRaw, 'Spreadsheet');
  const metadata = await readSpreadsheetMetadata(auth, id);
  return {
    spreadsheetId: metadata.spreadsheetId ?? id,
    spreadsheetName: metadata.properties?.title ?? '',
    timeZone: metadata.properties?.timeZone ?? '',
    worksheets: (metadata.sheets ?? []).map((sheet) => ({
      name: sheet.properties.title,
      sheetId: sheet.properties.sheetId,
    })),
  };
}

/** Reads row 1 headers for a worksheet, safely handling empty worksheets and missing/duplicate headers. */
export async function listWorksheetHeaders(
  auth: AuthContext,
  spreadsheetIdRaw: unknown,
  sheetNameRaw: unknown,
): Promise<{ headers: string[]; columns: SheetColumn[]; isEmpty: boolean }> {
  // A bounded A1 range is more consistently returned by the Sheets API than a bare row range.
  // Keep row 1 explicit so the selected worksheet's header fetch remains predictable.
  const [headerRow = []] = await readValues(auth, spreadsheetIdRaw, sheetNameRaw, 'A1:ZZ1');
  const columns = buildSheetColumns(headerRow);
  return {
    headers: columns.map((column) => column.name),
    columns,
    isEmpty: columns.length === 0,
  };
}

const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
const RFC_DATETIME = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}\s+\d{2}:\d{2}(?::\d{2})?\s+(?:[+-]\d{4}|GMT|UTC)$/i;

/** Formats a Date or timestamp string in the spreadsheet's IANA timezone as `YYYY-MM-DD HH:mm:ss`. */
export function formatDateForTimezone(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '00';
    const hour = get('hour') === '24' ? '00' : get('hour');
    return `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')}:${get('second')}`;
  } catch {
    return date.toISOString();
  }
}

export function formatCellValue(value: unknown, timeZone?: string): string | number | boolean {
  if (value === undefined || value === null) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? value : '';
  if (typeof value === 'boolean') return value;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '';
    return timeZone ? formatDateForTimezone(value, timeZone) : value.toISOString();
  }
  if (typeof value === 'string') {
    if (timeZone && (ISO_DATETIME.test(value.trim()) || RFC_DATETIME.test(value.trim()))) {
      const parsed = new Date(value.trim());
      if (!Number.isNaN(parsed.getTime())) return formatDateForTimezone(parsed, timeZone);
    }
    return value;
  }
  return JSON.stringify(value);
}

function parseUpdatedRowNumber(updatedRange?: string): number | undefined {
  if (!updatedRange) return undefined;
  const match = /(?:^|!)[A-Z]+(\d+)/i.exec(updatedRange);
  return match ? Number(match[1]) : undefined;
}

function rowObject(headers: string[], row: string[], rowNumber: number): Record<string, unknown> {
  const data: Record<string, unknown> = { row_number: rowNumber, values: row };
  headers.forEach((name, index) => {
    const key = name.trim() || `column_${index + 1}`;
    data[key] = row[index] ?? '';
  });
  return data;
}

async function toRow(context: StepContext, timeZone?: string): Promise<(string | number | boolean)[]> {
  const values = context.input.values;
  if (Array.isArray(values)) return values.map((value) => formatCellValue(value, timeZone));
  if (!values || typeof values !== 'object') throw new PermanentIntegrationError('Row values must be a JSON object or array', undefined, 'pre_dispatch');
  const [headerRow = []] = await readValues(context.auth, context.input.spreadsheetId, context.input.sheetName, '1:1');
  const columns = buildSheetColumns(headerRow);
  if (!columns.length) {
    throw new PermanentIntegrationError('Selected worksheet has no column headers in row 1.', undefined, 'pre_dispatch');
  }

  const entries = values as Record<string, unknown>;
  const knownKeys = new Set<string>();
  for (const column of columns) {
    knownKeys.add(column.key);
    knownKeys.add(column.name);
  }
  const unknown = Object.entries(entries)
    .filter(([key, val]) => !knownKeys.has(key) && val !== undefined && val !== null && String(val) !== '')
    .map(([key]) => key);
  if (unknown.length) {
    throw new PermanentIntegrationError(`Columns not found in header row: ${unknown.join(', ')}`, undefined, 'pre_dispatch');
  }

  return columns.map((column) => {
    const raw = Object.prototype.hasOwnProperty.call(entries, column.key)
      ? entries[column.key]
      : Object.prototype.hasOwnProperty.call(entries, column.name)
        ? entries[column.name]
        : undefined;
    return formatCellValue(raw, timeZone);
  });
}

export const sheetsApp: AppDefinition = {
  key: 'google_sheets',
  name: 'Google Sheets',
  description: 'Watch spreadsheets for new rows and add or update rows.',
  icon: 'thesvg-color:google-sheets-2026',
  category: 'Productivity',
  auth: { type: 'oauth2', provider: GOOGLE_PROVIDER, scopes: [GOOGLE_SCOPES.drive, GOOGLE_SCOPES.sheets] },
  triggers: [
    {
      key: 'new_row',
      type: 'polling',
      name: 'New Spreadsheet Row',
      description: 'Triggers when a new row is added.',
      inputFields: [spreadsheetField, sheetField],
      sample: { row_number: 2, Name: 'Ada Lovelace', Email: 'ada@example.com', values: ['Ada Lovelace', 'ada@example.com'] },
      async poll(context) {
        const [headers = [], ...rows] = await readValues(context.auth, context.input.spreadsheetId, context.input.sheetName);
        const items = rows
          .map((row, index) => ({ row, rowNumber: index + 2 }))
          .filter(({ row }) => row.some((cell) => String(cell).trim() !== ''))
          .slice(-WINDOW)
          .reverse();
        return items.map(({ row, rowNumber }) => {
          const hash = createHash('sha256').update(JSON.stringify(row)).digest('hex').slice(0, 12);
          return { id: `row:${rowNumber}:${hash}`, data: rowObject(headers, row, rowNumber) };
        });
      },
    },
  ],
  actions: [
    {
      key: 'append_row',
      name: 'Create Spreadsheet Row',
      description: 'Adds a new row to a worksheet.',
      inputFields: [
        driveField,
        spreadsheetSelectField,
        { key: 'spreadsheetName', label: 'Spreadsheet name', type: 'string', hidden: true },
        sheetField,
        { key: 'sheetId', label: 'Worksheet ID', type: 'number', hidden: true },
        {
          key: 'useSpreadsheetTimezone',
          label: 'Use Timezone set up on the spreadsheet to format date values?',
          type: 'boolean',
          default: true,
          hidden: true,
          helpText: 'Format date/time values using the timezone configured on this spreadsheet.',
        },
        {
          key: 'values',
          label: 'Row values',
          type: 'json',
          default: {},
          placeholder: '{"Name": "{{trigger.from}}", "Email": "{{trigger.from_email}}"}',
          helpText: 'Column values keyed by header name.',
        },
      ],
      sample: {
        spreadsheet_id: '1AbC…',
        spreadsheet_name: 'My Spreadsheet',
        sheet_name: 'Sheet1',
        updated_range: "'Sheet1'!A5:B5",
        updated_rows: 1,
        updated_columns: 2,
        updated_cells: 2,
        row_number: 5,
        values: ['Ada Lovelace', 'ada@example.com'],
      },
      async run(context) {
        const id = extractGoogleId(context.input.spreadsheetId, 'Spreadsheet');
        // On unless a workflow explicitly opted out before the option was hidden.
        const useTimezone = context.input.useSpreadsheetTimezone !== false;
        const [metadata, row] = await Promise.all([
          useTimezone ? readSpreadsheetMetadata(context.auth, id) : Promise.resolve(undefined),
          useTimezone ? Promise.resolve(undefined) : toRow(context),
        ]);
        const timeZone = useTimezone ? metadata?.properties?.timeZone : undefined;
        const resolvedRow = row ?? await toRow(context, timeZone);

        let result: {
          updates?: {
            updatedRange?: string;
            updatedRows?: number;
            updatedColumns?: number;
            updatedCells?: number;
            updatedData?: { values?: unknown[][] };
          };
        };
        try {
          result = await authorizedRequest(
            context.auth,
            `${API}/${id}/values/${range(context.input.sheetName, 'A1')}:append`,
            {
              method: 'POST',
              query: {
                valueInputOption: 'USER_ENTERED',
                insertDataOption: 'INSERT_ROWS',
                includeValuesInResponse: true,
              },
              json: { values: [resolvedRow] },
            },
          );
        } catch (error) {
          mapSheetsError(error, 'worksheet');
        }

        const updatedRange = result.updates?.updatedRange ?? '';
        const rowNumber = parseUpdatedRowNumber(updatedRange);
        return {
          spreadsheet_id: id,
          ...(context.input.spreadsheetName ? { spreadsheet_name: String(context.input.spreadsheetName) } : {}),
          sheet_name: String(context.input.sheetName ?? '').trim(),
          updated_range: updatedRange,
          updated_rows: result.updates?.updatedRows ?? 0,
          updated_columns: result.updates?.updatedColumns ?? 0,
          updated_cells: result.updates?.updatedCells ?? 0,
          ...(rowNumber !== undefined ? { row_number: rowNumber } : {}),
          values: result.updates?.updatedData?.values?.[0] ?? resolvedRow,
        };
      },
    },
    {
      key: 'update_row',
      name: 'Update Spreadsheet Row',
      description: 'Updates the values of an existing row.',
      inputFields: [
        driveField,
        spreadsheetSelectField,
        sheetField,
        { key: 'rowNumber', label: 'Row number', type: 'number', required: true },
        { key: 'values', label: 'Row values', type: 'json', required: true, helpText: 'JSON object keyed by header name, or a JSON array in column order.' },
      ],
      sample: { spreadsheet_id: '1AbC…', updated_range: "'Sheet1'!A3:B3", updated_cells: 2 },
      async run(context) {
        const id = extractGoogleId(context.input.spreadsheetId, 'Spreadsheet');
        const rowNumber = Number(context.input.rowNumber);
        if (!Number.isInteger(rowNumber) || rowNumber < 1) throw new PermanentIntegrationError('Row number must be a positive integer', undefined, 'pre_dispatch');
        const row = await toRow(context);
        try {
          const result = await authorizedRequest<{ updatedRange?: string; updatedCells?: number }>(
            context.auth,
            `${API}/${id}/values/${range(context.input.sheetName, `A${rowNumber}`)}`,
            {
              method: 'PUT',
              query: { valueInputOption: 'USER_ENTERED' },
              json: { values: [row] },
            },
          );
          return { spreadsheet_id: id, updated_range: result.updatedRange ?? '', updated_cells: result.updatedCells ?? 0 };
        } catch (error) {
          mapSheetsError(error, 'worksheet');
        }
      },
    },
  ],
  optionLoaders: {
    async drives(context) {
      const { drives } = await listDrives(context.auth);
      return drives.map((drive) => ({ label: drive.name, value: drive.id }));
    },
    async spreadsheets(context) {
      const { spreadsheets } = await listSpreadsheets(context.auth, {
        driveId: typeof context.input.driveId === 'string' ? context.input.driveId : undefined,
      });
      return spreadsheets.map((sheet) => ({ label: sheet.name, value: sheet.id, hint: `ID: ${sheet.id}` }));
    },
    async worksheets(context) {
      const { worksheets } = await listWorksheets(context.auth, context.input.spreadsheetId);
      return worksheets.map((sheet) => ({
        label: sheet.name,
        value: sheet.name,
        meta: { sheetId: sheet.sheetId },
      }));
    },
  },
};
