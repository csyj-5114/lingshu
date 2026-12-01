import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const testDirectory = await mkdtemp(join(tmpdir(), "lingshu-security-"));
process.env.DB_PATH = join(testDirectory, "lingshu.sqlite");
process.env.DATA_ENCRYPTION_KEY = "security-test-encryption-key-with-enough-entropy";
process.env.SKIP_SERVER_LISTEN = "1";

const {
  authenticate,
  createPhoneVerification,
  createSession,
  db,
  deleteAccount,
  destroySession,
  exportUserData,
  getOnlineUserIds,
  getPrivacyPreferences,
  getSession,
  mergeState,
  readState,
  registerAccount,
  reviewRegistration,
  updatePrivacyPreferences,
  writeState,
} = await import("../backend/database.mjs");
const { filterStateForUser } = await import("../backend/server.mjs");

after(async () => {
  db.close();
  await rm(testDirectory, { recursive: true, force: true });
});

function makeIdCard(sequence) {
  const base = `31010119900101${String(sequence).padStart(3, "0")}`;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const codes = ["1", "0", "X", "9", "8", "7", "6", "5", "4", "3", "2"];
  const sum = base
    .split("")
    .reduce((total, digit, index) => total + Number(digit) * weights[index], 0);
  return `${base}${codes[sum % 11]}`;
}

test("业务快照在 SQLite 中加密落盘", () => {
  const row = db.prepare("SELECT payload FROM app_state WHERE id = 1").get();
  assert.match(row.payload, /^enc:v1:/);
  assert.doesNotMatch(row.payload, /管理员|13900001120/);
  assert.equal(readState().users.some((user) => user.role === "ADMIN"), true);
});

test("登录签发 CSRF 会话，在线状态来自真实会话并可随退出立即消失", async () => {
  const admin = readState().users.find((user) => user.role === "ADMIN");
  const user = await authenticate("admin", "demo123");
  assert.equal(user.username, "admin");

  const session = createSession(user, {
    ip: "127.0.0.1",
    userAgent: "SecurityTest/1.0",
  });
  const loaded = getSession(session.token);
  assert.ok(session.csrfToken);
  assert.equal(loaded.user.id, admin.id);
  assert.equal(loaded.csrfHash.length, 64);
  assert.equal(getOnlineUserIds().has(admin.id), true);
  const onlineView = filterStateForUser(readState(), user);
  assert.equal(onlineView.users.find((item) => item.id === admin.id).online, true);
  destroySession(session.token);
  assert.equal(getOnlineUserIds().has(admin.id), false);
  const offlineView = filterStateForUser(readState(), user);
  assert.equal(offlineView.users.find((item) => item.id === admin.id).online, false);
});

test("分析类隐私偏好默认关闭，并可由用户主动开启", () => {
  const user = readState().users.find((item) => item.role === "ADMIN");
  const defaults = getPrivacyPreferences(user.id);
  assert.equal(defaults.productAnalytics, false);
  assert.equal(defaults.marketingMessages, false);
  const updated = updatePrivacyPreferences(user.id, { productAnalytics: true });
  assert.equal(updated.productAnalytics, true);
  assert.equal(updated.marketingMessages, false);
});

test("用户可以导出自己的数据并永久注销账号", async () => {
  const phone = "13810001991";
  const verification = createPhoneVerification(phone, "register");
  const registration = await registerAccount({
    role: "PATIENT",
    phone,
    realName: "注销测试患者",
    idCard: makeIdCard("991"),
    password: "patient123",
    verificationCode: verification.code,
    address: "上海市静安区测试路 100 号",
    mapLocation: { x: 1.2, y: 2.3 },
    accepted: true,
    healthDataConsent: true,
  });
  const exported = exportUserData(registration.user.id);
  assert.equal(exported.account.username, registration.user.username);
  assert.equal(exported.privacy.productAnalytics, false);

  await deleteAccount(
    registration.user.id,
    "patient123",
    "注销账号",
  );
  assert.equal(readState().users.some((user) => user.id === registration.user.id), false);
  assert.equal(
    db.prepare("SELECT 1 FROM credentials WHERE user_id = ?").get(registration.user.id),
    undefined,
  );
});

test("医生注销不会连带删除其他患者的医疗记录", async () => {
  const admin = readState().users.find((user) => user.role === "ADMIN");
  const phone = "13810001992";
  const verification = createPhoneVerification(phone, "register");
  const registration = await registerAccount({
    role: "DOCTOR",
    phone,
    realName: "待注销医生",
    idCard: makeIdCard("992"),
    password: "doctor1234",
    verificationCode: verification.code,
    address: "上海市静安区测试路 200 号",
    mapLocation: { x: 1.3, y: 2.4 },
    accepted: true,
    healthDataConsent: true,
    qualification: {
      institution: "注销测试医院",
      department: "全科医学科",
      licenseNo: "DOCTOR-DELETE-TEST",
      documentName: "doctor.png",
      documentType: "image/png",
      documentData: "data:image/png;base64,iVBORw0KGgo=",
    },
  });
  reviewRegistration(admin.id, registration.user.id, "approve", "测试通过");
  const before = readState();
  before.prescriptions.push({
    id: "rx-preserve-for-patient",
    consultationId: "consult-preserve",
    patientId: "patient-not-deleted",
    patientName: "其他患者",
    doctorId: registration.user.id,
    doctorName: registration.user.realName,
    status: "transferred",
    items: [],
  });
  writeState(before, admin.id, "TEST_PRESERVE_MEDICAL_RECORD");

  await deleteAccount(registration.user.id, "doctor1234", "注销账号");
  const after = readState();
  assert.equal(after.users.some((user) => user.id === registration.user.id), false);
  const preserved = after.prescriptions.find(
    (prescription) => prescription.id === "rx-preserve-for-patient",
  );
  assert.equal(preserved.patientId, "patient-not-deleted");
  assert.equal(preserved.doctorId, null);
  assert.equal(preserved.doctorName, "已注销医生");
});

test("医生和药师只能收到与自己业务相关的最小必要用户数据", () => {
  const users = [
    {
      id: "patient-1",
      realName: "已分配患者",
      role: "PATIENT",
      phone: "13800000001",
      medicalHistory: "敏感病史一",
    },
    {
      id: "patient-2",
      realName: "未分配患者",
      role: "PATIENT",
      phone: "13800000002",
      medicalHistory: "敏感病史二",
    },
    {
      id: "doctor-1",
      realName: "接诊医生",
      role: "DOCTOR",
      phone: "13800000003",
      department: "呼吸内科",
    },
    {
      id: "doctor-2",
      realName: "其他医生",
      role: "DOCTOR",
      phone: "13800000004",
      department: "全科医学科",
    },
    {
      id: "pharmacist-1",
      realName: "审方药师",
      role: "PHARMACIST",
      phone: "13800000005",
      pharmacyId: "pharmacy-1",
    },
  ];
  const state = {
    users,
    registrations: [{ userId: "patient-1", licenseNo: "PRIVATE" }],
    consultations: [
      {
        id: "consult-1",
        patientId: "patient-1",
        doctorId: "doctor-1",
        paymentStatus: "paid",
      },
      {
        id: "consult-2",
        patientId: "patient-2",
        doctorId: "doctor-1",
        paymentStatus: "unpaid",
      },
    ],
    prescriptions: [
      {
        id: "rx-1",
        consultationId: "consult-1",
        patientId: "patient-1",
        doctorId: "doctor-1",
        pharmacyId: "pharmacy-1",
      },
      {
        id: "rx-2",
        consultationId: "consult-2",
        patientId: "patient-2",
        doctorId: "doctor-2",
        pharmacyId: "pharmacy-2",
      },
    ],
    triageSessions: [{ patientId: "patient-2", symptom: "私密症状" }],
    appointments: [{ patientId: "patient-2", doctorId: "doctor-2" }],
    notifications: [],
    drugs: [],
    pharmacies: [],
  };
  const doctorView = filterStateForUser(state, users[2]);
  assert.equal(doctorView.registrations.length, 0);
  assert.equal(doctorView.consultations.length, 1);
  assert.equal(doctorView.users.find((item) => item.id === "patient-1").phone, "13800000001");
  assert.equal(doctorView.users.find((item) => item.id === "patient-2").phone, undefined);
  assert.equal(doctorView.users.find((item) => item.id === "patient-2").medicalHistory, undefined);

  const pharmacistView = filterStateForUser(state, users[4]);
  assert.equal(pharmacistView.registrations.length, 0);
  assert.equal(pharmacistView.prescriptions.length, 1);
  assert.equal(pharmacistView.consultations.length, 1);
  assert.equal(pharmacistView.users.find((item) => item.id === "patient-1").phone, "13800000001");
  assert.equal(pharmacistView.users.find((item) => item.id === "patient-2").phone, undefined);
  assert.equal(pharmacistView.users.find((item) => item.id === "doctor-1").phone, "13800000003");
  assert.equal(pharmacistView.triageSessions.length, 0);
  assert.equal(pharmacistView.appointments.length, 0);
});

test("管理员不能替药师重新分配所属药房", () => {
  const admin = readState().users.find((user) => user.role === "ADMIN");
  const initial = readState();
  initial.users.push({
    id: "pharmacist-fixed-pharmacy",
    username: "lspha999999",
    realName: "固定药房药师",
    role: "PHARMACIST",
    status: 1,
    approvalStatus: "approved",
    pharmacyId: "pharmacy-chosen-by-pharmacist",
    pharmacyName: "药师自主选择的药房",
    pharmacyAddress: "上海市静安区测试路 300 号",
    pharmacyLicenseNo: "PH-CHOSEN-001",
  });
  writeState(initial, admin.id, "TEST_ADD_FIXED_PHARMACY");

  const attempted = readState();
  const pharmacist = attempted.users.find(
    (user) => user.id === "pharmacist-fixed-pharmacy",
  );
  pharmacist.pharmacyId = "pharmacy-assigned-by-admin";
  pharmacist.pharmacyName = "管理员试图分配的药房";
  const saved = mergeState(admin, attempted);
  const preserved = saved.users.find(
    (user) => user.id === "pharmacist-fixed-pharmacy",
  );
  assert.equal(preserved.pharmacyId, "pharmacy-chosen-by-pharmacist");
  assert.equal(preserved.pharmacyName, "药师自主选择的药房");
});

test("多进程快照写入使用版本检查避免静默覆盖", () => {
  const admin = readState().users.find((user) => user.role === "ADMIN");
  const first = readState();
  const stale = readState();
  first.version = Number(first.version || 0) + 1;
  writeState(first, admin.id, "TEST_OPTIMISTIC_WRITE");
  stale.version = Number(stale.version || 0) + 1;
  assert.throws(
    () => writeState(stale, admin.id, "TEST_STALE_WRITE"),
    (error) => error.code === "STATE_CONFLICT" && error.status === 409,
  );
});
