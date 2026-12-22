import { Router } from 'express';
import { authenticate, authorize, authorizeSelfOrAdmin } from '../middleware/auth.js';
import { createUser, getUsers, getUser, updateUser, deleteUser, resetUserPassword, resendUserInvite } from '../controllers/adminControllers.js';
import { eraseUser, exportUserData } from '../controllers/privacyController.js';
import { validateCreateUser, validateUpdateUser } from '../middleware/validate.js';

const router = Router();

/**
  * @swagger
  * /api/users:
  *   post:
  *     summary: Create a new user
  *     tags: [Users]
  *     security:
  *       - cookieAuth: []
 *     requestBody:
 *       required: true
 *       description: >
 *         Admin invite only — server assigns a random password hash and emails
 *         a setup link (/setup-account?token=...). Clients must not send a password.
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [full_name, email, role]
 *             properties:
 *               full_name:
 *                 type: string
 *               email:
 *                 type: string
 *               role:
 *                 type: string
 *                 enum: [admin, supervisor]
  *     responses:
  *       201:
  *         description: User created successfully
  *       400:
  *         description: Bad request
 */
router.post("/", authenticate, authorize("admin"), validateCreateUser, createUser);

/**
 * @swagger
 * /api/users:
 *   get:
 *     summary: Get all users
 *     tags: [Users]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: List of users
 *       401:
 *         description: Unauthorized
 */
router.get("/", authenticate, authorize("admin"), getUsers);

/**
 * @swagger
 * /api/users/{id}:
 *   get:
 *     summary: Get user by ID
 *     tags: [Users]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         schema:
 *           type: string
 *         required: true
 *         description: User ID
 *     responses:
 *       200:
 *         description: User information retrieved successfully
 *       404:
 *         description: User not found
 */
router.get("/:id", authenticate, authorizeSelfOrAdmin, getUser);

/**
 * @swagger
 * /api/users/{id}/export:
 *   get:
 *     summary: Export all personal data held about a user (GDPR access request)
 *     tags: [Users]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: JSON with the user row (no credentials), audit entries, and resolved violation references
 *       404:
 *         description: User not found
 */
router.get("/:id/export", authenticate, authorize("admin"), exportUserData);

/**
 * @swagger
 * /api/users/{id}/erase:
 *   post:
 *     summary: Erase a user (GDPR) — anonymize name/email, remove credential, deactivate, revoke sessions
 *     tags: [Users]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: User erased
 *       404:
 *         description: User not found
 *       409:
 *         description: Already erased
 */
router.post("/:id/erase", authenticate, authorize("admin"), eraseUser);

/**
 * @swagger
 * /api/users/{id}:
 *   put:
 *     summary: Update user information
 *     tags: [Users]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         schema:
 *           type: string
 *         required: true
 *         description: User ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               full_name:
 *                 type: string
 *               role:
 *                 type: string
 *               is_active:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: User information updated successfully
 *       404:
 *         description: User not found
 */
router.put("/:id", authenticate, authorize("admin"), validateUpdateUser, updateUser);
router.patch("/:id", authenticate, authorize("admin"), validateUpdateUser, updateUser);
/**
 * @swagger
 * /api/users/{id}/reset-password:
 *   post:
 *     summary: Email the user a crypto-random temporary password (never returned in the response)
 *     tags: [Users]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: "{ message }"
 */
router.post("/:id/reset-password", authenticate, authorize("admin"), resetUserPassword);

/**
 * @swagger
 * /api/users/{id}/resend-invite:
 *   post:
 *     summary: Email a fresh account-setup link to a user who has not finished setup
 *     tags: [Users]
 *     security:
 *       - cookieAuth: []
 *     responses:
 *       200:
 *         description: "{ message }"
 *       404:
 *         description: User not found
 *       409:
 *         description: User already set up, inactive, or erased
 */
router.post("/:id/resend-invite", authenticate, authorize("admin"), resendUserInvite);

/**
 * @swagger
 * /api/users/{id}:
 *   delete:
 *     summary: Delete a user
 *     tags: [Users]
 *     security:
 *       - cookieAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         schema:
 *           type: string
 *         required: true
 *         description: User ID
 *     responses:
 *       200:
 *         description: User deleted successfully
 *       404:
 *         description: User not found
 */
router.delete("/:id", authenticate, authorize("admin"), deleteUser);

export default router;
