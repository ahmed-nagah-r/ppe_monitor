import { Router } from 'express'
import { authenticate } from '../middleware/auth.js'
import { authStrictLimiter, authWriteLimiter } from '../middleware/rateLimit.js'
import {
  validateChangePassword,
  validateLogin,
  validateRequestPasswordReset,
  validateResendInvite,
  validateResetPassword,
  validateSetupAccount,
  validateVerifyEmail,
} from '../middleware/validate.js'
import {
  changePassword,
  login,
  logout,
  me,
  requestPasswordReset,
  resetPassword,
  resendInviteEmail,
  setupAccount,
  verifyEmail,
} from '../controllers/authController.js'

const router = Router()

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     summary: Login to the system
 *     tags: [Auth]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email:
 *                 type: string
 *               password:
 *                 type: string
 *     responses:
 *       200:
 *         description: Login successful
 *       401:
 *         description: Invalid credentials
 */
router.post('/login', authStrictLimiter, validateLogin, login)

/**
 * @swagger
 * /api/auth/logout:
 *   post:
 *     summary: Logout from the system
 *     tags: [Auth]
 *     responses:
 *       200:
 *         description: Logout successful
 */
router.post('/logout', authWriteLimiter, authenticate, logout)

/**
 * @swagger
 * /api/auth/me:
 *   get:
 *     summary: Get current user information
 *     tags: [Auth]
 *     responses:
 *       200:
 *         description: User information retrieved successfully
 *       404:
 *         description: User not found
 */
router.get('/me', authenticate, me)
router.post('/change-password', authWriteLimiter, authenticate, validateChangePassword, changePassword)
router.post('/verify-email', authStrictLimiter, validateVerifyEmail, verifyEmail)
router.post('/setup-account', authStrictLimiter, validateSetupAccount, setupAccount)
router.post('/resend-invite', authStrictLimiter, validateResendInvite, resendInviteEmail)
router.post('/request-password-reset', authStrictLimiter, validateRequestPasswordReset, requestPasswordReset)
router.post('/reset-password', authStrictLimiter, validateResetPassword, resetPassword)

export default router
