import amqp from 'amqplib';
export const go = () => amqp.connect(process.env.BROKER);
