/**
 * 通讯录人员检索（层次 3）单测。
 *
 * 覆盖三件事：
 *  1. 平台返回的 JSON 能解析出「人」（字段跨版本容错，缺 ID 的丢弃）；
 *  2. 关键词为空 / 平台不支持时，返回**可读原因**而不是空数组假装查无此人；
 *  3. 解析失败（非 JSON、字段全空）不会崩，也不会凭空造人。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Platform } from '@unimsg/shared';
import {
  parseDwsContactSearch,
  parseFeishuDeptUsers,
  parseFeishuUserSearch,
  searchPeople,
} from './contactDirectory';

test('钉钉搜索：真实返回是 {result:[{orgEmployeeModel:{orgUserId,orgUserName}}]}', () => {
  const stdout = JSON.stringify({
    success: true,
    result: [
      { orgEmployeeModel: { orgUserId: 'u-001', orgUserName: '杨老师', depts: [{ deptName: '教务部' }] } },
      { orgEmployeeModel: { orgUserId: 'u-002', orgUserName: '张三' } },
    ],
  });
  const people = parseDwsContactSearch(stdout);
  assert.equal(people.length, 2);
  assert.deepEqual(people[0], { id: 'u-001', name: '杨老师', detail: '教务部' });
  assert.equal(people[1].id, 'u-002');
});

test('钉钉搜索：扁平/旧版结构也认，缺 userId 的人被丢弃（--user 发不出去）', () => {
  const stdout = JSON.stringify({
    result: [
      { userId: 'u-100', name: '李四' },
      { name: '没有 ID 的人' },
      { orgEmployeeModel: { orgUserName: '只有名字' } },
    ],
  });
  const people = parseDwsContactSearch(stdout);
  assert.equal(people.length, 1);
  assert.equal(people[0].id, 'u-100');
});

test('钉钉搜索：非 JSON / 空结果不崩也不造人', () => {
  assert.deepEqual(parseDwsContactSearch('not json'), []);
  assert.deepEqual(parseDwsContactSearch('{"result":[]}'), []);
  assert.deepEqual(parseDwsContactSearch('null'), []);
});

test('飞书搜索：search/v1/user 的 users[] 解析成 open_id + 名字', () => {
  const data = {
    users: [
      { open_id: 'ou_aaa', name: '杨老师', department_ids: ['od-1'] },
      { open_id: 'ou_bbb', en_name: 'Alice' },
      { name: '没有 open_id' },
    ],
  };
  const people = parseFeishuUserSearch(data);
  assert.equal(people.length, 2);
  assert.deepEqual(people[0], { id: 'ou_aaa', name: '杨老师', detail: 'od-1' });
  assert.equal(people[1].name, 'Alice');
});

test('飞书部门列人：contact/v3/users 的 items[] 同样解析', () => {
  const data = { items: [{ open_id: 'ou_ccc', name: '王五' }] };
  const people = parseFeishuDeptUsers(data);
  assert.deepEqual(people, [{ id: 'ou_ccc', name: '王五' }]);
  assert.deepEqual(parseFeishuDeptUsers({}), []);
});

test('关键词为空：返回「请输入关键词」提示，不列全公司的人', async () => {
  for (const platform of [Platform.FEISHU, Platform.DINGTALK]) {
    const r = await searchPeople(platform, '   ');
    assert.equal(r.available, true);
    assert.equal(r.items.length, 0);
    assert.match(r.source ?? '', /关键词/);
  }
});

test('不支持的平台：如实说明为什么没有通讯录，而不是返回空列表', async () => {
  const wechat = await searchPeople(Platform.WECHAT, '杨');
  assert.equal(wechat.available, false);
  assert.match(wechat.reason ?? '', /微信个人版没有通讯录接口/);

  const mail = await searchPeople(Platform.MAIL, '杨');
  assert.equal(mail.available, false);
  assert.match(mail.reason ?? '', /邮箱/);
});