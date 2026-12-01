import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { atomicWriteFileSync } from './atomic-file';

describe('atomic manifest publication', () => {
  let directory: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'manifest-test-'));
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('replaces a complete manifest', () => {
    const destination = path.join(directory, 'manifest.json');
    fs.writeFileSync(destination, '{"old":true}');
    atomicWriteFileSync(destination, '{"new":true}');
    expect(JSON.parse(fs.readFileSync(destination, 'utf8'))).toEqual({ new: true });
    expect(fs.readdirSync(directory)).toEqual(['manifest.json']);
  });

  it('preserves the previous manifest if flushing the new file fails', () => {
    const destination = path.join(directory, 'manifest.json');
    fs.writeFileSync(destination, '{"old":true}');
    jest.spyOn(require('fs'), 'fsyncSync').mockImplementation(() => {
      throw new Error('interrupted write');
    });
    expect(() => atomicWriteFileSync(destination, '{"new":true}')).toThrow('interrupted write');
    expect(JSON.parse(fs.readFileSync(destination, 'utf8'))).toEqual({ old: true });
    expect(fs.readdirSync(directory)).toEqual(['manifest.json']);
  });
});
