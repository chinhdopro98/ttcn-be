const express = require("express");
const router = express.Router();
const Booking = require("../models/bookingModel");
const Car = require("../models/carModel");
const User = require("../models/userModel");
const moment = require("moment");
require("dotenv").config();
const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
const stripeCurrency = (process.env.STRIPE_CURRENCY || "inr").toLowerCase();
const stripe = stripeSecretKey ? require("stripe")(stripeSecretKey) : null;
const { v4: uuidv4 } = require("uuid");
const { authMiddleware } = require("../middlewares/authMiddleware");
const { sendMail } = require("../controller/emailCtrl");
const CHECKOUT_SESSION_PLACEHOLDER = "{CHECKOUT_SESSION_ID}";

const resolvePaymentMethodId = async ({ paymentMethodId, token }) => {
  if (paymentMethodId) return paymentMethodId;
  if (!token?.id) return null;

  const paymentMethod = await stripe.paymentMethods.create({
    type: "card",
    card: { token: token.id },
    billing_details: token?.email ? { email: token.email } : undefined,
  });

  return paymentMethod.id;
};

const parseBookingTime = (value) => {
  if (!value) return null;
  const formats = [
    "MMM DD YYYY HH:mm",
    "MMM D YYYY HH:mm",
    "MM/DD/YYYY HH:mm A",
    moment.ISO_8601,
  ];
  const parsed = moment(value, formats, true);
  return parsed.isValid() ? parsed : null;
};

const hasTimeOverlap = (fromA, toA, fromB, toB) => {
  const startA = parseBookingTime(fromA);
  const endA = parseBookingTime(toA);
  const startB = parseBookingTime(fromB);
  const endB = parseBookingTime(toB);

  if (!startA || !endA || !startB || !endB) {
    return false;
  }

  return startA.isBefore(endB) && startB.isBefore(endA);
};

const findApprovedOverlapBooking = async ({ carid, from, to }) => {
  const approvedBookings = await Booking.find({
    carid,
    approve: 1,
  }).select("bookedTimeSlots");

  for (const booking of approvedBookings) {
    if (
      hasTimeOverlap(
        from,
        to,
        booking?.bookedTimeSlots?.from,
        booking?.bookedTimeSlots?.to
      )
    ) {
      return booking;
    }
  }

  return null;
};

const buildSuccessUrl = (successUrl) => {
  if (!successUrl) return "";
  if (successUrl.includes(CHECKOUT_SESSION_PLACEHOLDER)) {
    return successUrl;
  }

  const separator = successUrl.includes("?") ? "&" : "?";
  return `${successUrl}${separator}session_id=${CHECKOUT_SESSION_PLACEHOLDER}`;
};

const normalizeCheckoutPayload = (payload) => {
  const totalHours = Number(payload.totalHours);
  const totalMoney = Number(payload.totalMoney);
  return {
    userid: payload.userid,
    carid: payload.carid,
    totalHours: Number.isFinite(totalHours) ? totalHours : 0,
    totalMoney: Number.isFinite(totalMoney) ? Math.round(totalMoney) : 0,
    driverRequired: payload.driverRequired || "no",
    bookedTimeSlots: {
      from: payload?.bookedTimeSlots?.from || "",
      to: payload?.bookedTimeSlots?.to || "",
    },
    note: payload.note || "",
    successUrl: payload.successUrl || "",
    cancelUrl: payload.cancelUrl || "",
  };
};

router.post("/bookcar", async (req, res) => {
  const { token, paymentMethodId } = req.body;
  try {
    if (!stripe) {
      return res.status(500).json({
        message: "Stripe is not configured. Missing STRIPE_SECRET_KEY.",
      });
    }

    const amount = Number(req.body.totalMoney);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ message: "Invalid totalMoney amount" });
    }

    const customer = await stripe.customers.create({
      email: token?.email || req.body?.email,
    });

    const resolvedPaymentMethodId = await resolvePaymentMethodId({
      paymentMethodId,
      token,
    });
    if (!resolvedPaymentMethodId) {
      return res.status(400).json({
        message:
          "Missing payment method. Send paymentMethodId or legacy Stripe token.",
      });
    }

    const paymentIntent = await stripe.paymentIntents.create(
      {
        amount: Math.round(amount),
        currency: stripeCurrency,
        customer: customer.id,
        payment_method: resolvedPaymentMethodId,
        receipt_email: token?.email || req.body?.email,
        confirm: true,
        error_on_requires_action: true,
      },
      {
        idempotencyKey: uuidv4(),
      }
    );

    if (paymentIntent && paymentIntent.status === "succeeded") {
      req.body.transactionId = paymentIntent.id;
      const newbooking = new Booking(req.body);
      await newbooking.save();
      const car = await Car.findOne({ _id: req.body.carid });
      car.bookedTimeSlots.push(req.body.bookedTimeSlots);
      await car.save();
      res.send("Your booking is successfull");
    } else {
      return res.status(400).json({
        message: "Payment not completed",
        paymentStatus: paymentIntent?.status,
      });
    }
  } catch (error) {
    return res.status(400).json(error);
  }
});

router.post("/create-checkout-session", async (req, res) => {
  try {
    if (!stripe) {
      return res.status(500).json({
        message: "Stripe is not configured. Missing STRIPE_SECRET_KEY.",
      });
    }

    const payload = normalizeCheckoutPayload(req.body);
    const { carid, totalMoney, bookedTimeSlots, successUrl, cancelUrl } =
      payload;

    if (
      !carid ||
      !bookedTimeSlots.from ||
      !bookedTimeSlots.to ||
      !successUrl ||
      !cancelUrl
    ) {
      return res.status(400).json({
        message: "Missing required booking data to create checkout session.",
      });
    }

    if (!Number.isFinite(totalMoney) || totalMoney <= 0) {
      return res.status(400).json({ message: "Invalid totalMoney amount" });
    }

    const car = await Car.findById(carid);
    if (!car) {
      return res.status(404).json({ message: "Car not found" });
    }

    const overlapBooking = await findApprovedOverlapBooking({
      carid,
      from: bookedTimeSlots.from,
      to: bookedTimeSlots.to,
    });
    if (overlapBooking) {
      return res.status(409).json({
        message: "Selected timeslot is already booked.",
      });
    }

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [
        {
          price_data: {
            currency: stripeCurrency,
            unit_amount: totalMoney,
            product_data: {
              name: `Car booking - ${car.name}`,
              description: `${bookedTimeSlots.from} - ${bookedTimeSlots.to}`,
            },
          },
          quantity: 1,
        },
      ],
      success_url: buildSuccessUrl(successUrl),
      cancel_url: cancelUrl,
      metadata: {
        userid: String(payload.userid || ""),
        carid: String(carid),
        totalHours: String(payload.totalHours || 0),
        totalMoney: String(totalMoney),
        driverRequired: String(payload.driverRequired || "no"),
        from: String(bookedTimeSlots.from),
        to: String(bookedTimeSlots.to),
        note: String(payload.note || ""),
      },
    });

    return res.json({
      sessionId: session.id,
      checkoutUrl: session.url,
      url: session.url,
      sessionUrl: session.url,
    });
  } catch (error) {
    return res.status(400).json(error);
  }
});

router.post("/checkout-success", async (req, res) => {
  try {
    if (!stripe) {
      return res.status(500).json({
        message: "Stripe is not configured. Missing STRIPE_SECRET_KEY.",
      });
    }

    const { sessionId, bookingId } = req.body || {};
    if (!sessionId) {
      return res.status(400).json({ message: "Missing sessionId" });
    }

    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (!session || session.payment_status !== "paid") {
      return res.status(400).json({
        message: "Payment has not been completed.",
      });
    }

    const existingByTransaction = await Booking.findOne({
      transactionId: sessionId,
    });
    if (existingByTransaction) {
      return res.json({
        message: "Thanh toán thành công. Đơn đặt xe đã được ghi nhận.",
        bookingId: existingByTransaction._id,
      });
    }

    const metadata = session.metadata || {};
    const bookingData = {
      userid: metadata.userid,
      carid: metadata.carid,
      totalHours: Number(metadata.totalHours),
      totalMoney: Number(metadata.totalMoney),
      driverRequired: metadata.driverRequired || "no",
      bookedTimeSlots: {
        from: metadata.from,
        to: metadata.to,
      },
      statusPayment: 1,
      approve: 0,
      transactionId: sessionId,
    };

    if (
      !bookingData.userid ||
      !bookingData.carid ||
      !bookingData.bookedTimeSlots.from ||
      !bookingData.bookedTimeSlots.to ||
      !Number.isFinite(bookingData.totalMoney) ||
      bookingData.totalMoney <= 0
    ) {
      return res.status(400).json({
        message: "Checkout session metadata is incomplete.",
      });
    }

    const overlapBooking = await findApprovedOverlapBooking({
      carid: bookingData.carid,
      from: bookingData.bookedTimeSlots.from,
      to: bookingData.bookedTimeSlots.to,
    });
    if (overlapBooking) {
      return res.status(409).json({
        message:
          "Thanh toán thành công nhưng khung giờ đã có người đặt. Vui lòng liên hệ hỗ trợ để hoàn tiền.",
      });
    }

    let booking = null;
    if (bookingId) {
      booking = await Booking.findById(bookingId);
      if (booking) {
        booking.transactionId = sessionId;
        booking.statusPayment = 1;
        await booking.save();
      }
    }

    if (!booking) {
      booking = new Booking(bookingData);
      await booking.save();
    }

    await Car.findByIdAndUpdate(bookingData.carid, {
      $addToSet: {
        bookedTimeSlots: {
          from: bookingData.bookedTimeSlots.from,
          to: bookingData.bookedTimeSlots.to,
        },
      },
    });

    return res.json({
      message: "Thanh toán thành công. Đơn đặt xe đã được ghi nhận.",
      bookingId: booking._id,
    });
  } catch (error) {
    return res.status(400).json(error);
  }
});

router.post("/bookingcar", async (req, res) => {
  try {
    const carid = req.body.carid;
    const from = req.body.bookedTimeSlots.from;
    const to = req.body.bookedTimeSlots.to;
    let bookingTo = "";
    let bookingFrom = "";
    const bookings = await Booking.find({ carid: carid });

    let check = false;
    if (bookings.length > 0) {
      bookings.forEach((booking) => {
        if (
          (from > booking.bookedTimeSlots.from &&
            from < booking.bookedTimeSlots.to &&
            booking.approve === 1) ||
          (to > booking.bookedTimeSlots.from &&
            from < booking.bookedTimeSlots.to &&
            booking.approve === 1)
        ) {
          check = true;
          bookingTo = booking.bookedTimeSlots.to;
          bookingFrom = booking.bookedTimeSlots.from;
        }
      });
    }
    if (check) {
      res.send({
        check: true,
        message: `Bạn thất bại. Thời gian bạn đặt đã có người thuê xe!\n${bookingTo} -${bookingFrom}`,
      });
    } else {
      req.body.transactionId = uuidv4();
      const newbooking = new Booking(req.body);
      newbooking.statusPayment = 0;
      await newbooking.save();
      const car = await Car.findOne({ _id: req.body.carid });
      await car.save();
      res.send({
        check: false,
        message: "Bạn đã đặt xe thành công!",
      });
    }
  } catch {
    return res.status(400).json(error);
  }
});
router.get("/getallbookings", authMiddleware, async (req, res) => {
  const { _id } = req.user;
  const user = await User.findById(_id);
  try {
    const bookings = await Booking.find().populate("carid").populate("userid");
    res.send(bookings);
  } catch (error) {
    return res.status(400).json(error);
  }
});
router.get("/get-booking/by-owner", authMiddleware, async (req, res) => {
  const { _id } = req.user;
  const user = await User.findById(_id);
  let bookings = [];
  try {
    const cars = await Car.find({
      user: _id,
    });
    for await (const car of cars) {
      const booking = await Booking.find({
        carid: car._id,
      })
        .populate("carid")
        .populate("userid");
      bookings.push(booking);
    }

    res.send(bookings);
  } catch (error) {
    return res.status(400).json(error);
  }
});
router.post("/status-approve", async (req, res) => {
  try {
    const booking = await Booking.findOne({ _id: req.body._id });
    await booking.updateOne({ $set: { approve: 1 } });
    const nameCar = await Car.findById(booking.carid);
    const htmlSend = `Chào bạn! Cảm ơn bạn đã đặt hàng. Đơn hàng đã được phê duyệt! \n Tên xe: ${nameCar.name} \n Thời gian: ${booking.bookedTimeSlots.from} đến ${booking.bookedTimeSlots.to} \n Chúng tôi sẽ liên lạc với bạn để làm thủ tục thuê xe!`;
    const datas = {
      to: "nguyenchinh291298@gmail.com",
      text: "Công ty cho thuê xe auto-movie",
      subject: "Đơn xe của bạn đã được phê duyệt!",
      html: htmlSend,
    };
    await sendMail(datas);
    res.send({
      id: req.body._id,
      status: "success",
      approve: req.body.approve,
    });
  } catch {
    return res.status(400).json(error);
  }
});

router.post("/update-status", async (req, res) => {
  try {
    const booking = await Booking.findOne({ _id: req.body._id });
    let check = false;
    if (req.body.approve === 1) {
      const bookings = await Booking.find({ carid: booking.carid });
      const from = booking.bookedTimeSlots.from;
      const to = booking.bookedTimeSlots.to;
      if (bookings.length > 0) {
        bookings.forEach((booking) => {
          if (
            (from > booking.bookedTimeSlots.from &&
              from < booking.bookedTimeSlots.to &&
              booking.approve === 1) ||
            (to > booking.bookedTimeSlots.from &&
              from < booking.bookedTimeSlots.to &&
              booking.approve === 1)
          ) {
            check = true;
          }
        });
      }
      if (!check) {
        await booking.updateOne({ $set: { approve: req.body.approve } });
        const nameCar = await Car.findById(booking.carid);
        // const mailUser = await User.findById(booking.userid);
        // console.log(mailUser.email);
        const htmlSend = `Chào bạn! Cảm ơn bạn đã đặt hàng. Đơn hàng đã được phê duyệt! \n Tên xe: ${nameCar.name} \n Thời gian: ${booking.bookedTimeSlots.from} đến ${booking.bookedTimeSlots.to} \n Chúng tôi sẽ liên lạc với bạn để làm thủ tục thuê xe!`;
        const datas = {
          to: "nguyenchinh291298@gmail.com",
          text: "Công ty cho thuê xe auto-movie",
          subject: "Đơn xe của bạn đã được phê duyệt!",
          html: htmlSend,
        };
        await sendMail(datas);
      }
    } else {
      await booking.updateOne({ $set: { approve: req.body.approve } });
    }
    res.send({
      id: req.body._id,
      status: "success",
      check,
      approve: check ? booking.approve : req.body.approve,
    });
  } catch {
    return res.status(400).json(error);
  }
});

router.post("/update", async (req, res) => {
  id = req.body._id;
  totalHours = req.body.totalHours;
  totalMoney = req.body.totalMoney;
  bookedTimeSlots = req.body.bookedTimeSlots;
  driverRequired = req.body.driverRequired;
  const bookingUpdate = await Booking.findByIdAndUpdate(
    id,
    { totalHours, totalMoney, bookedTimeSlots, driverRequired },
    {
      new: true,
    }
  );
  const booking = await Booking.findById(id)
    .populate("userid")
    .populate("carid");
  res.send({
    booking,
    status: "success",
  });
});

router.post("/delete", async (req, res) => {
  try {
    await Booking.findOneAndDelete({ _id: req.body._id });
    res.json({
      status: "success",
      id: req.body._id,
    });
  } catch (error) {
    return res.status(400).json(error);
  }
});
router.get("/data-chart", async (req, res) => {
  try {
    const threeMonthsAgo = moment().subtract(1, "months").startOf("day"); // Tính thời điểm 3 tháng trước

    const result = await Booking.aggregate([
      {
        $match: {
          createdAt: {
            $gte: new Date(threeMonthsAgo),
          },
        },
      },
      {
        $group: {
          _id: {
            $dateToString: { format: "%Y-%m-%d", date: "$createdAt" },
          },
          count: { $sum: 1 },
        },
      },
      {
        $sort: {
          _id: 1,
        },
      },
      {
        $project: {
          date: "$_id",
          count: 1,
          _id: 0,
        },
      },
    ]);

    const dateMap = new Map();

    const start = moment(threeMonthsAgo);
    const end = moment().endOf("day");

    while (start.isBefore(end)) {
      const date = start.format("YYYY-MM-DD");
      dateMap.set(date, 0);
      start.add(1, "day");
    }

    for (let i = 0; i < result.length; i++) {
      dateMap.set(result[i].date, result[i].count);
    }

    const response = Array.from(dateMap, ([date, count]) => ({ date, count }));

    res.json(response);
  } catch (error) {
    return res.status(400).json(error);
  }
});

router.get("/total-money", async (req, res) => {
  try {
    const sixMonthsAgo = moment().subtract(6, "months").startOf("month"); // Tính thời điểm 6 tháng trước

    const result = await Booking.aggregate([
      {
        $match: {
          createdAt: {
            $gte: new Date(sixMonthsAgo),
          },
        },
      },
      {
        $group: {
          _id: {
            $dateToString: { format: "%Y-%m", date: "$createdAt" },
          },
          totalMoney: { $sum: "$totalMoney" },
        },
      },
      {
        $project: {
          month: "$_id",
          totalMoney: "$totalMoney",
          _id: 0,
        },
      },
    ]);

    const dateMap = new Map();

    const start = moment(sixMonthsAgo).startOf("month");
    const end = moment().startOf("month");

    while (start.isBefore(end)) {
      const month = start.format("YYYY-MM");
      dateMap.set(month, 0);
      start.add(1, "month");
    }

    for (let i = 0; i < result.length; i++) {
      dateMap.set(result[i].month, result[i].totalMoney);
    }

    const response = Array.from(dateMap, ([month, totalMoney]) => ({
      month,
      totalMoney,
    }));

    res.json(response);
  } catch (error) {
    return res.status(400).json(error);
  }
});

module.exports = router;
